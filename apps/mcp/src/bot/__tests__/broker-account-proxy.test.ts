import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiCallError,
  type AccountBrowserProxyResponse,
  type AccountPreferencesResponse,
  type ApiClient,
} from "../../api-client.js";
import { parseEnvProxyOverride, validateProxyUrl } from "../proxy-url.js";
import { BrokerRefusal } from "../broker/refusal.js";
import { OperatorBroker } from "../broker/operator.js";
import {
  peekStickyProxyForProfile,
  resolveLaunchProxy,
  resolveStickyProxyForProfile,
  SquirewrightDriver,
  type LaunchedSquirewrightChrome,
  type SquirewrightLaunchOptions,
} from "../driver/index.js";
import { RawCdpClient, type CdpTransport } from "../driver/squirewright/cdp-client.js";

class MockCdpTransport implements CdpTransport {
  private onMsg: ((msg: string) => void) | null = null;
  private onCls: ((err?: Error) => void) | null = null;
  closed = false;

  send(message: string): void {
    const parsed = JSON.parse(message) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (typeof parsed.id !== "number") return;
    let result: Record<string, unknown> = {};
    if (parsed.method === "Target.getTargets") {
      result = {
        targetInfos: [
          {
            targetId: "target_1",
            type: "page",
            url: "https://example.test/",
            title: "Example",
          },
        ],
      };
    } else if (parsed.method === "Target.attachToTarget") {
      result = { sessionId: `sess_${String(parsed.params?.targetId ?? "1")}` };
    } else if (parsed.method === "Page.getFrameTree") {
      result = {
        frameTree: {
          frame: {
            id: "frame_main",
            url: "https://example.test/",
          },
        },
      };
    }
    queueMicrotask(() => {
      if (!this.closed) {
        this.onMsg?.(JSON.stringify({ id: parsed.id, result }));
      }
    });
  }

  onMessage(handler: (message: string) => void): void {
    this.onMsg = handler;
  }

  onClose(handler: (error?: Error) => void): void {
    this.onCls = handler;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.onCls?.();
  }
}

async function createMockDriver(options: SquirewrightLaunchOptions): Promise<SquirewrightDriver> {
  const profileDir = options.profileDir ?? null;
  const effectiveProxy = resolveLaunchProxy({
    profileDir: profileDir ?? "",
    ephemeralProfile: profileDir === null,
    ...(options.proxy !== undefined ? { proxy: options.proxy } : {}),
    ...(options.overrideProxy !== undefined ? { overrideProxy: options.overrideProxy } : {}),
    ...(options.defaultProxy !== undefined ? { defaultProxy: options.defaultProxy } : {}),
  });
  const transport = new MockCdpTransport();
  const client = new RawCdpClient(transport);
  let exited = false;
  const launcher: LaunchedSquirewrightChrome = {
    client,
    process: null,
    profileDir,
    chromeIdentity: null,
    locale: "en-US",
    timezoneId: "UTC",
    egressGeo: null,
    proxy: effectiveProxy,
    transportKind: "pipe",
    isProcessExited: () => exited,
    close: async () => {
      exited = true;
      await client.close();
    },
  };
  return await SquirewrightDriver.createFromLauncher(launcher);
}

describe("proxy-url helpers", () => {
  it("validates schemes and parses TRUSTY_SQUIRE_PROXY_URL without echoing credentials", () => {
    expect(parseEnvProxyOverride(undefined)).toEqual({ kind: "unset" });
    expect(parseEnvProxyOverride("  ")).toEqual({ kind: "unset" });
    expect(parseEnvProxyOverride("direct")).toEqual({ kind: "direct" });
    expect(parseEnvProxyOverride("NONE")).toEqual({ kind: "direct" });
    expect(parseEnvProxyOverride("socks5://donymac:1080")).toEqual({
      kind: "proxy",
      proxy: { server: "socks5://donymac:1080" },
    });

    const secret = "env-secret-pw";
    let thrown: unknown;
    try {
      parseEnvProxyOverride(`ftp://alice:${secret}@donymac:21`);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(BrokerRefusal);
    expect((thrown as BrokerRefusal).code).toBe("invalid_proxy_config");
    expect((thrown as BrokerRefusal).message).not.toContain(secret);
    expect(() => validateProxyUrl("donymac:1080")).toThrow();
  });
});

describe("OperatorBroker account browser proxy & TRUSTY_SQUIRE_PROXY_URL", () => {
  let sandboxDir: string;
  let profileDir: string;
  let origEnvProxy: string | undefined;
  let brokers: OperatorBroker[] = [];

  const principal = { agentId: "test-agent", clientId: "test-client" };
  const account = {
    accountId: "acct_proxy_test",
    agentSessionToken: "agent_tok_1",
    apiBaseUrl: "http://api.example.test",
  };

  beforeEach(() => {
    sandboxDir = mkdtempSync(join(tmpdir(), "ts-broker-acct-proxy-"));
    profileDir = join(sandboxDir, "chrome-profile");
    mkdirSync(profileDir, { recursive: true });
    origEnvProxy = process.env.TRUSTY_SQUIRE_PROXY_URL;
    delete process.env.TRUSTY_SQUIRE_PROXY_URL;
    brokers = [];
  });

  afterEach(async () => {
    for (const broker of brokers.reverse()) {
      await broker.shutdown().catch(() => undefined);
    }
    vi.restoreAllMocks();
    if (origEnvProxy === undefined) delete process.env.TRUSTY_SQUIRE_PROXY_URL;
    else process.env.TRUSTY_SQUIRE_PROXY_URL = origEnvProxy;
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it("applies precedence: input.proxy > TRUSTY_SQUIRE_PROXY_URL > sticky > account default", async () => {
    const getBrowserProxy = vi.fn<() => Promise<AccountBrowserProxyResponse>>(async () => ({
      configured: true,
      display_server: "socks5://account-default:1080",
      has_credentials: false,
      proxy_url: "socks5://account-default:1080",
    }));
    const receivedProxies: Array<{ proxy?: string; ephemeral?: boolean }> = [];

    const broker = new OperatorBroker({
      registryBaseUrl: "http://unused.test",
      defaultProfileDir: profileDir,
      apiFactory: () => ({ getBrowserProxy }) as unknown as ApiClient,
      squirewrightDriverFactory: async (ctx) => {
        receivedProxies.push({
          ...(ctx.proxy !== undefined ? { proxy: ctx.proxy } : {}),
          ...(ctx.ephemeral !== undefined ? { ephemeral: ctx.ephemeral } : {}),
        });
        return await createMockDriver({
          ...(ctx.proxy !== undefined ? { proxy: ctx.proxy } : {}),
        });
      },
    });
    brokers.push(broker);

    // 4. Account default applies to durable & ephemeral without writing sticky-proxy.
    const sAccount = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-acct",
    );
    await broker.closeSession(principal, { sessionId: sAccount.sessionId }, "req-acct-close");
    expect(receivedProxies.at(-1)).toEqual({ proxy: "socks5://account-default:1080" });
    expect(peekStickyProxyForProfile(profileDir)).toBeNull();

    const sEph = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account, ephemeral: true },
      "req-eph",
    );
    await broker.closeSession(principal, { sessionId: sEph.sessionId }, "req-eph-close");
    expect(receivedProxies.at(-1)).toEqual({
      proxy: "socks5://account-default:1080",
      ephemeral: true,
    });

    // 2a. TRUSTY_SQUIRE_PROXY_URL=direct bypasses account default without calling API.
    const callsBeforeDirect = getBrowserProxy.mock.calls.length;
    process.env.TRUSTY_SQUIRE_PROXY_URL = "direct";
    const sDirect = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-direct",
    );
    await broker.closeSession(principal, { sessionId: sDirect.sessionId }, "req-direct-close");
    expect(receivedProxies.at(-1)).toEqual({});
    expect(getBrowserProxy.mock.calls.length).toBe(callsBeforeDirect);
    delete process.env.TRUSTY_SQUIRE_PROXY_URL;

    // 3. Durable profile sticky proxy wins over account default.
    resolveStickyProxyForProfile(profileDir, "http://sticky-u:sticky-p@sticky.example:8080");
    const sSticky = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-sticky",
    );
    await broker.closeSession(principal, { sessionId: sSticky.sessionId }, "req-sticky-close");
    expect(receivedProxies.at(-1)).toEqual({
      proxy: "http://sticky-u:sticky-p@sticky.example:8080",
    });

    // 2b. Host-local TRUSTY_SQUIRE_PROXY_URL=<url> overrides sticky and account default.
    process.env.TRUSTY_SQUIRE_PROXY_URL = "socks5://host-override:1080";
    const sEnv = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-env",
    );
    await broker.closeSession(principal, { sessionId: sEnv.sessionId }, "req-env-close");
    expect(receivedProxies.at(-1)).toEqual({ proxy: "socks5://host-override:1080" });

    // 1. Explicit input.proxy overrides TRUSTY_SQUIRE_PROXY_URL, sticky, and account default.
    const sExplicit = await broker.open(
      principal,
      {
        serviceUrl: "https://example.test/",
        account,
        proxy: "http://explicit.example:9090",
      },
      "req-explicit",
    );
    await broker.closeSession(principal, { sessionId: sExplicit.sessionId }, "req-explicit-close");
    expect(receivedProxies.at(-1)).toEqual({ proxy: "http://explicit.example:9090" });
  });

  it("handles 404/initial outage directly, and fails closed after a proxy was observed or on malformed API/env URLs", async () => {
    let mode: "404" | "503" | "configured" | "malformed" | "cleared" = "404";
    const getBrowserProxy = vi.fn<() => Promise<AccountBrowserProxyResponse>>(async () => {
      if (mode === "404") {
        throw new ApiCallError(404, "not_found", "Not found");
      }
      if (mode === "503") {
        throw new ApiCallError(503, "service_unavailable", "Service unavailable");
      }
      if (mode === "malformed") {
        return {
          configured: true,
          display_server: "ftp://bad:21",
          has_credentials: true,
          proxy_url: "ftp://alice:secret-api-pw@bad:21",
        };
      }
      if (mode === "cleared") {
        return {
          configured: false,
          display_server: null,
          has_credentials: false,
          proxy_url: null,
        };
      }
      return {
        configured: true,
        display_server: "socks5://donymac:1080",
        has_credentials: false,
        proxy_url: "socks5://donymac:1080",
      };
    });

    const receivedProxies: Array<string | undefined> = [];
    const broker = new OperatorBroker({
      registryBaseUrl: "http://unused.test",
      defaultProfileDir: profileDir,
      apiFactory: () => ({ getBrowserProxy }) as unknown as ApiClient,
      squirewrightDriverFactory: async (ctx) => {
        receivedProxies.push(ctx.proxy);
        return await createMockDriver({
          ...(ctx.proxy !== undefined ? { proxy: ctx.proxy } : {}),
        });
      },
    });
    brokers.push(broker);

    // 404 from older API -> proceeds direct.
    const s404 = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-404",
    );
    await broker.closeSession(principal, { sessionId: s404.sessionId }, "req-404-close");
    expect(receivedProxies.at(-1)).toBeUndefined();

    // 503 when no proxy was ever observed -> proceeds direct.
    mode = "503";
    const sInitial503 = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-503-init",
    );
    await broker.closeSession(principal, { sessionId: sInitial503.sessionId }, "req-503-init-close");
    expect(receivedProxies.at(-1)).toBeUndefined();

    // Malformed URL from API -> fails closed without echoing credentials.
    mode = "malformed";
    await expect(
      broker.open(principal, { serviceUrl: "https://example.test/", account }, "req-malformed"),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(BrokerRefusal);
      expect((err as BrokerRefusal).code).toBe("invalid_proxy_config");
      expect((err as BrokerRefusal).message).not.toContain("secret-api-pw");
      return true;
    });

    // Observe a valid configured proxy for this account.
    mode = "configured";
    const sOk = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-ok",
    );
    await broker.closeSession(principal, { sessionId: sOk.sessionId }, "req-ok-close");
    expect(receivedProxies.at(-1)).toBe("socks5://donymac:1080");

    // Subsequent 503 after observing a proxy -> fails closed!
    mode = "503";
    await expect(
      broker.open(principal, { serviceUrl: "https://example.test/", account }, "req-503-after"),
    ).rejects.toMatchObject({
      name: "BrokerRefusal",
      code: "proxy_config_unavailable",
    });

    // Owner explicitly clears proxy -> proceeds direct again (and future 503 proceeds direct).
    mode = "cleared";
    const sCleared = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-cleared",
    );
    await broker.closeSession(principal, { sessionId: sCleared.sessionId }, "req-cleared-close");
    expect(receivedProxies.at(-1)).toBeUndefined();

    mode = "503";
    const sAfterClear503 = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-503-after-clear",
    );
    await broker.closeSession(
      principal,
      { sessionId: sAfterClear503.sessionId },
      "req-503-after-clear-close",
    );
    expect(receivedProxies.at(-1)).toBeUndefined();
  });

  it("refreshes account default proxy on the next shared-cell open after live sessions close", async () => {
    let currentProxyUrl: string | null = "socks5://old:1080";
    const getBrowserProxy = vi.fn<() => Promise<AccountBrowserProxyResponse>>(async () =>
      currentProxyUrl !== null
        ? {
            configured: true,
            display_server: currentProxyUrl,
            has_credentials: false,
            proxy_url: currentProxyUrl,
          }
        : {
            configured: false,
            display_server: null,
            has_credentials: false,
            proxy_url: null,
          },
    );

    const launchCalls: Array<{
      proxy?: SquirewrightLaunchOptions["proxy"];
      overrideProxy?: SquirewrightLaunchOptions["overrideProxy"];
      defaultProxy?: SquirewrightLaunchOptions["defaultProxy"];
    }> = [];

    vi.spyOn(SquirewrightDriver, "launch").mockImplementation(async (options = {}) => {
      launchCalls.push({
        ...(options.proxy !== undefined ? { proxy: options.proxy } : {}),
        ...(options.overrideProxy !== undefined ? { overrideProxy: options.overrideProxy } : {}),
        ...(options.defaultProxy !== undefined ? { defaultProxy: options.defaultProxy } : {}),
      });
      return await createMockDriver(options);
    });

    const broker = new OperatorBroker({
      registryBaseUrl: "http://unused.test",
      defaultProfileDir: profileDir,
      apiFactory: () => ({ getBrowserProxy }) as unknown as ApiClient,
    });
    brokers.push(broker);

    // Session 1 launches with socks5://old:1080 without writing sticky-proxy.
    const s1 = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-cell-1",
    );
    expect(launchCalls).toEqual([{ defaultProxy: { server: "socks5://old:1080" } }]);
    expect(peekStickyProxyForProfile(profileDir)).toBeNull();

    // Owner updates proxy on /vault/settings while Session 1 is live.
    currentProxyUrl = "socks5://new:1080";
    await broker.closeSession(principal, { sessionId: s1.sessionId }, "req-cell-1-close");

    // Session 2 tears down & launches fresh with socks5://new:1080.
    const s2 = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-cell-2",
    );
    expect(launchCalls).toHaveLength(2);
    expect(launchCalls[1]).toEqual({ defaultProxy: { server: "socks5://new:1080" } });
    expect(peekStickyProxyForProfile(profileDir)).toBeNull();
    await broker.closeSession(principal, { sessionId: s2.sessionId }, "req-cell-2-close");

    // Owner clears proxy on /vault/settings; Session 3 launches direct.
    currentProxyUrl = null;
    const s3 = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-cell-3",
    );
    expect(launchCalls).toHaveLength(3);
    expect(launchCalls[2]).toEqual({});
    await broker.closeSession(principal, { sessionId: s3.sessionId }, "req-cell-3-close");
  });

  it("refuses malformed or incomplete 200 responses ({} or {configured:false} without proxy_url:null) without clearing observed state before an outage", async () => {
    let responseMode: "configured" | "empty_obj" | "incomplete_clear" | "bad_false_payload" | "503" =
      "configured";
    const getBrowserProxy = vi.fn<() => Promise<AccountBrowserProxyResponse>>(async () => {
      if (responseMode === "configured") {
        return {
          configured: true,
          display_server: "socks5://donymac:1080",
          has_credentials: false,
          proxy_url: "socks5://donymac:1080",
        };
      }
      if (responseMode === "empty_obj") {
        return {} as AccountBrowserProxyResponse;
      }
      if (responseMode === "incomplete_clear") {
        return { configured: false } as AccountBrowserProxyResponse;
      }
      if (responseMode === "bad_false_payload") {
        return {
          configured: false,
          display_server: null,
          has_credentials: false,
          proxy_url: "socks5://unexpected:1080",
        };
      }
      throw new ApiCallError(503, "service_unavailable", "Service unavailable");
    });

    const broker = new OperatorBroker({
      registryBaseUrl: "http://unused.test",
      defaultProfileDir: profileDir,
      apiFactory: () => ({ getBrowserProxy }) as unknown as ApiClient,
      squirewrightDriverFactory: async (ctx) =>
        await createMockDriver({
          ...(ctx.proxy !== undefined ? { proxy: ctx.proxy } : {}),
        }),
    });
    brokers.push(broker);

    // 1. Observe a valid configured proxy.
    const s1 = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", account },
      "req-malformed-1",
    );
    await broker.closeSession(principal, { sessionId: s1.sessionId }, "req-malformed-1-close");

    // 2. Empty JSON object {} must throw invalid_proxy_config and NOT clear observed state.
    responseMode = "empty_obj";
    await expect(
      broker.open(principal, { serviceUrl: "https://example.test/", account }, "req-malformed-2"),
    ).rejects.toMatchObject({
      name: "BrokerRefusal",
      code: "invalid_proxy_config",
    });

    // 3. Incomplete {"configured":false} missing explicit proxy_url: null must ALSO throw invalid_proxy_config
    // and MUST NOT clear observed state.
    responseMode = "incomplete_clear";
    await expect(
      broker.open(principal, { serviceUrl: "https://example.test/", account }, "req-malformed-2b"),
    ).rejects.toMatchObject({
      name: "BrokerRefusal",
      code: "invalid_proxy_config",
    });

    // 4. Contradictory { configured: false, proxy_url: "..." } also throws invalid_proxy_config.
    responseMode = "bad_false_payload";
    await expect(
      broker.open(principal, { serviceUrl: "https://example.test/", account }, "req-malformed-3"),
    ).rejects.toMatchObject({
      name: "BrokerRefusal",
      code: "invalid_proxy_config",
    });

    // 5. Subsequent outage must STILL fail closed instead of dropping to direct egress.
    responseMode = "503";
    await expect(
      broker.open(principal, { serviceUrl: "https://example.test/", account }, "req-malformed-4"),
    ).rejects.toMatchObject({
      name: "BrokerRefusal",
      code: "proxy_config_unavailable",
    });
  });

  it.each(["direct", "none"])(
    "carries TRUSTY_SQUIRE_PROXY_URL=%s past sticky profiles and shared-cell compatibility, while explicit input.proxy still wins",
    async (alias) => {
      // Pin a sticky proxy on the durable profile.
      resolveStickyProxyForProfile(profileDir, "http://sticky-u:sticky-p@sticky.example:8080");

      const launchedProxies: Array<string | null> = [];
      vi.spyOn(SquirewrightDriver, "launch").mockImplementation(async (options = {}) => {
        const driver = await createMockDriver(options);
        launchedProxies.push(driver.effectiveProxyUrl);
        return driver;
      });

      const broker = new OperatorBroker({
        registryBaseUrl: "http://unused.test",
        defaultProfileDir: profileDir,
      });
      brokers.push(broker);

      // 1. With TRUSTY_SQUIRE_PROXY_URL=direct|none, durable launch ignores sticky proxy and runs direct.
      process.env.TRUSTY_SQUIRE_PROXY_URL = alias;
      const sDirect = await broker.open(
        principal,
        { serviceUrl: "https://example.test/" },
        `req-${alias}-1`,
      );
      expect(launchedProxies.at(-1)).toBeNull();
      // Sticky file on disk stays untouched.
      expect(peekStickyProxyForProfile(profileDir)?.server).toBe("http://sticky.example:8080");
      await broker.closeSession(principal, { sessionId: sDirect.sessionId }, `req-${alias}-1-close`);

      // 2. Explicit input.proxy still wins over TRUSTY_SQUIRE_PROXY_URL=direct|none.
      const sExplicit = await broker.open(
        principal,
        { serviceUrl: "https://example.test/", proxy: "http://explicit.example:9090" },
        `req-${alias}-2`,
      );
      expect(launchedProxies.at(-1)).toBe("http://explicit.example:9090||");

      // 3. While that proxied cell is still active, a direct-override open must NOT reuse it.
      await expect(
        broker.open(principal, { serviceUrl: "https://example.test/" }, `req-${alias}-3`),
      ).rejects.toMatchObject({
        name: "BrokerRefusal",
        code: "incompatible_runtime",
      });

      await broker.closeSession(
        principal,
        { sessionId: sExplicit.sessionId },
        `req-${alias}-2-close`,
      );
    },
  );
});

describe("OperatorBroker Gmail OTP live preference enforcement", () => {
  let sandboxDir: string;
  let profileDir: string;
  let brokers: OperatorBroker[] = [];

  const principal = { agentId: "otp-agent", clientId: "otp-client" };
  const account = {
    accountId: "acct_otp_pref",
    agentSessionToken: "agent_tok_otp",
    apiBaseUrl: "http://api.example.test",
  };

  beforeEach(() => {
    sandboxDir = mkdtempSync(join(tmpdir(), "ts-broker-gmail-pref-"));
    profileDir = join(sandboxDir, "chrome-profile");
    mkdirSync(profileDir, { recursive: true });
    brokers = [];
  });

  afterEach(async () => {
    for (const broker of brokers.reverse()) {
      await broker.shutdown().catch(() => undefined);
    }
    vi.restoreAllMocks();
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it("enforces live consent_operator_inbox_otp across vault.verifyEmail and vault.otp and fails closed on API outage after opt-out", async () => {
    let inboxOtpPref: boolean | "error" = false;
    let prefRevision = 4;
    const getAccountPreferences = vi.fn<() => Promise<AccountPreferencesResponse>>(async () => {
      if (inboxOtpPref === "error") {
        throw new Error("Preferences API timed out");
      }
      return {
        preferences: {
          registry_enabled: false,
          consent_operator_inbox_otp: inboxOtpPref,
          revision: prefRevision,
        },
      };
    });
    const readGmailSpy = vi.fn(async (kind: "code" | "link") =>
      kind === "link"
        ? ({ status: "available", value: "https://example.test/verify?token=abc123" } as const)
        : ({ status: "available", value: "482910" } as const),
    );
    const navigateSpy = vi.fn(async () => undefined);
    let createdDriver!: SquirewrightDriver;

    const broker = new OperatorBroker({
      registryBaseUrl: "http://unused.test",
      defaultProfileDir: profileDir,
      apiFactory: () => ({ getAccountPreferences }) as unknown as ApiClient,
      squirewrightDriverFactory: async (ctx) => {
        const driver = await createMockDriver({
          ...(ctx.proxy !== undefined ? { proxy: ctx.proxy } : {}),
        });
        createdDriver = driver;
        vi.spyOn(driver, "readGmailVerification").mockImplementation(readGmailSpy);
        vi.spyOn(driver, "navigate").mockImplementation(navigateSpy);
        return driver;
      },
    });
    brokers.push(broker);

    const opened = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", repl: true, account },
      "req-open-otp",
    );
    const sessionId = opened.sessionId!;
    const current = await createdDriver.currentPage();
    const page = {
      contextId: current.handle.contextId,
      pageId: current.handle.pageId,
      docGen: current.handle.docGen,
    };

    // 1. With consent_operator_inbox_otp=false, vault.verifyEmail returns disabled without touching Gmail.
    const verifyDisabled = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.verifyEmail",
        params: { ...page, topOrigin: "https://example.test" },
      },
      "req-verify-disabled",
    );
    expect(verifyDisabled.ok).toBe(true);
    expect(verifyDisabled.result).toEqual({
      opened: false,
      status: "disabled",
      reason: "Gmail OTP & verification links is disabled in https://trustysquire.ai/vault/settings",
    });
    expect(readGmailSpy).not.toHaveBeenCalled();

    // 2. With consent_operator_inbox_otp=false, vault.otp({ gmail }) returns unavailable + disabled reason without touching Gmail.
    const otpDisabled = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.otp",
        params: {
          ...page,
          topOrigin: "https://example.test",
          target: { kind: "selector", selector: "input[name='code']" },
          gmail: {},
        },
      },
      "req-otp-disabled",
    );
    expect(otpDisabled.ok).toBe(true);
    expect(otpDisabled.result).toMatchObject({
      injected: false,
      status: "unavailable",
      code: "otp_unavailable",
      reason: "Gmail OTP & verification links is disabled in https://trustysquire.ai/vault/settings",
    });
    expect(readGmailSpy).not.toHaveBeenCalled();

    // 3. Transient API outage after observing false MUST still fail closed (zero Gmail reads).
    inboxOtpPref = "error";
    const verifyOutage = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.verifyEmail",
        params: { ...page, topOrigin: "https://example.test" },
      },
      "req-verify-outage",
    );
    expect(verifyOutage.ok).toBe(true);
    expect(verifyOutage.result).toEqual({
      opened: false,
      status: "disabled",
      reason: "Gmail OTP & verification links is disabled in https://trustysquire.ai/vault/settings",
    });
    expect(readGmailSpy).not.toHaveBeenCalled();

    // 4. Owner toggles Gmail OTP back ON (new revision) -> immediately resumes reading Gmail on the same session!
    inboxOtpPref = true;
    prefRevision = 5;
    const verifyEnabled = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.verifyEmail",
        params: { ...page, topOrigin: "https://example.test" },
      },
      "req-verify-enabled",
    );
    expect(verifyEnabled.ok).toBe(true);
    expect(verifyEnabled.result).toEqual({ opened: true, status: "opened" });
    expect(readGmailSpy).toHaveBeenCalledTimes(1);
    expect(navigateSpy).toHaveBeenCalledWith(
      "https://example.test/verify?token=abc123",
      expect.anything(),
    );

    await broker.closeSession(principal, { sessionId }, "req-close-otp");
  });

  it("rejects an older delayed Gmail preference response after a newer opt-out and stays fail-closed on a following outage", async () => {
    let resolveDelayed!: (value: AccountPreferencesResponse) => void;
    const delayedAllow = new Promise<AccountPreferencesResponse>((resolve) => {
      resolveDelayed = resolve;
    });
    let callCount = 0;
    const getAccountPreferences = vi.fn<() => Promise<AccountPreferencesResponse>>(async () => {
      callCount += 1;
      if (callCount === 1) {
        return await delayedAllow;
      }
      if (callCount === 2) {
        return {
          preferences: {
            registry_enabled: false,
            consent_operator_inbox_otp: false,
            revision: 5,
          },
        };
      }
      if (callCount === 3) {
        throw new Error("Preferences API outage");
      }
      return {
        preferences: {
          registry_enabled: false,
          consent_operator_inbox_otp: true,
          revision: 6,
        },
      };
    });

    const readGmailSpy = vi.fn(async () => ({
      status: "available" as const,
      value: "https://example.test/verify?token=fresh",
    }));
    const navigateSpy = vi.fn(async () => undefined);
    let createdDriver!: SquirewrightDriver;

    const broker = new OperatorBroker({
      registryBaseUrl: "http://unused.test",
      defaultProfileDir: profileDir,
      apiFactory: () => ({ getAccountPreferences }) as unknown as ApiClient,
      squirewrightDriverFactory: async (ctx) => {
        const driver = await createMockDriver({
          ...(ctx.proxy !== undefined ? { proxy: ctx.proxy } : {}),
        });
        createdDriver = driver;
        vi.spyOn(driver, "readGmailVerification").mockImplementation(readGmailSpy);
        vi.spyOn(driver, "navigate").mockImplementation(navigateSpy);
        return driver;
      },
    });
    brokers.push(broker);

    const opened = await broker.open(
      principal,
      { serviceUrl: "https://example.test/", repl: true, account },
      "req-open-overlap",
    );
    const sessionId = opened.sessionId!;
    const current = await createdDriver.currentPage();
    const page = {
      contextId: current.handle.contextId,
      pageId: current.handle.pageId,
      docGen: current.handle.docGen,
    };

    // Call 1 starts first (will receive stale rev 4: true).
    const firstPromise = broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.verifyEmail",
        params: { ...page, topOrigin: "https://example.test" },
      },
      "req-overlap-1",
    );
    await vi.waitFor(() => expect(getAccountPreferences).toHaveBeenCalledTimes(1));

    // Call 2 overlaps and returns newer rev 5: false first.
    const secondRes = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.verifyEmail",
        params: { ...page, topOrigin: "https://example.test" },
      },
      "req-overlap-2",
    );
    expect(secondRes.ok).toBe(true);
    expect(secondRes.result).toEqual({
      opened: false,
      status: "disabled",
      reason: "Gmail OTP & verification links is disabled in https://trustysquire.ai/vault/settings",
    });

    // Now release delayed older rev 4: true -> must NOT undo rev 5 opt-out or read Gmail!
    resolveDelayed({
      preferences: {
        registry_enabled: false,
        consent_operator_inbox_otp: true,
        revision: 4,
      },
    });
    const firstRes = await firstPromise;
    expect(firstRes.ok).toBe(true);
    expect(firstRes.result).toEqual({
      opened: false,
      status: "disabled",
      reason: "Gmail OTP & verification links is disabled in https://trustysquire.ai/vault/settings",
    });
    expect(readGmailSpy).not.toHaveBeenCalled();

    // Call 3 hits an API outage right after -> cached rev 5 opt-out still blocks Gmail reads!
    const outageRes = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.verifyEmail",
        params: { ...page, topOrigin: "https://example.test" },
      },
      "req-overlap-3-outage",
    );
    expect(outageRes.ok).toBe(true);
    expect(outageRes.result).toEqual({
      opened: false,
      status: "disabled",
      reason: "Gmail OTP & verification links is disabled in https://trustysquire.ai/vault/settings",
    });
    expect(readGmailSpy).not.toHaveBeenCalled();

    // Call 4 receives newer rev 6: true -> updates cache and reads Gmail.
    const reenabledRes = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.verifyEmail",
        params: { ...page, topOrigin: "https://example.test" },
      },
      "req-overlap-4-reenabled",
    );
    expect(reenabledRes.ok).toBe(true);
    expect(reenabledRes.result).toEqual({ opened: true, status: "opened" });
    expect(readGmailSpy).toHaveBeenCalledTimes(1);

    await broker.closeSession(principal, { sessionId }, "req-close-overlap");
  });
});
