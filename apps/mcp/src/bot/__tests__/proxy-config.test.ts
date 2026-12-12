import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearConfiguredProxy,
  formatProxyForDisplay,
  proxySettingsToUrl,
  readConfiguredProxy,
  resolveProxyConfigPath,
  validateProxyUrl,
  writeConfiguredProxy,
} from "../proxy-config.js";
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

async function createMockDriver(
  options: SquirewrightLaunchOptions,
): Promise<SquirewrightDriver> {
  const profileDir = options.profileDir ?? null;
  const effectiveProxy = resolveLaunchProxy({
    profileDir: profileDir ?? "",
    ephemeralProfile: profileDir === null,
    ...(options.proxy !== undefined ? { proxy: options.proxy } : {}),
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

describe("proxy-config store", () => {
  let sandboxDir: string;
  let origXdg: string | undefined;
  let origHome: string | undefined;

  beforeEach(() => {
    sandboxDir = mkdtempSync(join(tmpdir(), "ts-proxy-cfg-"));
    origXdg = process.env.XDG_CONFIG_HOME;
    origHome = process.env.HOME;
    process.env.XDG_CONFIG_HOME = join(sandboxDir, "xdg");
    process.env.HOME = join(sandboxDir, "home");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = origXdg;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it("resolves config path dynamically from XDG_CONFIG_HOME or HOME", () => {
    expect(resolveProxyConfigPath()).toBe(join(sandboxDir, "xdg", "trusty-squire", "proxy.json"));
    delete process.env.XDG_CONFIG_HOME;
    expect(resolveProxyConfigPath()).toBe(
      join(sandboxDir, "home", ".config", "trusty-squire", "proxy.json"),
    );
  });

  it("validates allowed schemes and rejects bad URLs without leaking credentials", () => {
    for (const url of [
      "http://proxy.example:8080",
      "https://proxy.example:8443",
      "socks4://10.0.0.2:1080",
      "socks5://donymac:1080",
      "socks5h://donymac:1080",
      "http://alice%40acct:s3cr%3At@proxy.example:8080",
    ]) {
      expect(() => validateProxyUrl(url)).not.toThrow();
    }

    expect(validateProxyUrl("http://alice%40acct:s3cr%3At@proxy.example:8080")).toEqual({
      server: "http://proxy.example:8080",
      username: "alice@acct",
      password: "s3cr:t",
    });

    const secret = "top-secret-proxy-pass";
    for (const bad of [
      "",
      "   ",
      "donymac:1080",
      `ftp://alice:${secret}@proxy.example:21`,
      `http://${secret}@`,
      "socks5://",
    ]) {
      let thrown: unknown;
      try {
        validateProxyUrl(bad);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(String(thrown)).not.toContain(secret);
    }
  });

  it("redacts credentials in formatProxyForDisplay and reconstructs URL via proxySettingsToUrl", () => {
    expect(formatProxyForDisplay(null)).toBe("direct (none)");
    expect(formatProxyForDisplay({ server: "socks5://donymac:1080" })).toBe("socks5://donymac:1080");
    const authed = {
      server: "http://proxy.example:8080",
      username: "user@acct",
      password: "p:ss",
    };
    const displayed = formatProxyForDisplay(authed);
    expect(displayed).toBe("http://proxy.example:8080 (authenticated)");
    expect(displayed).not.toContain("user@acct");
    expect(displayed).not.toContain("p:ss");
    expect(validateProxyUrl(proxySettingsToUrl(authed))).toEqual(authed);
  });

  it("round-trips proxy.json with 0600 mode, atomic write, and idempotent clear", () => {
    expect(readConfiguredProxy()).toBeNull();

    const saved = writeConfiguredProxy("http://alice:secret@proxy.example:8080");
    expect(saved).toEqual({
      server: "http://proxy.example:8080",
      username: "alice",
      password: "secret",
    });

    const configPath = resolveProxyConfigPath();
    if (process.platform !== "win32") {
      expect((statSync(configPath).mode & 0o777).toString(8)).toBe("600");
    }
    // No stray temporary files left next to proxy.json.
    expect(readdirSync(join(sandboxDir, "xdg", "trusty-squire"))).toEqual(["proxy.json"]);
    expect(readConfiguredProxy()).toEqual(saved);

    expect(clearConfiguredProxy()).toBe(true);
    expect(clearConfiguredProxy()).toBe(false);
    expect(readConfiguredProxy()).toBeNull();
  });

  it("fails closed with BrokerRefusal when proxy.json is corrupt", () => {
    const configPath = resolveProxyConfigPath();
    mkdirSync(join(sandboxDir, "xdg", "trusty-squire"), { recursive: true });

    const secret = "never-leak-this-password";
    for (const content of [
      "{truncated",
      "[]",
      JSON.stringify({}),
      JSON.stringify({ url: "donymac:1080" }),
      JSON.stringify({ url: `ftp://user:${secret}@proxy.example:21` }),
    ]) {
      writeFileSync(configPath, content, "utf8");
      let thrown: unknown;
      try {
        readConfiguredProxy();
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(BrokerRefusal);
      const refusal = thrown as BrokerRefusal;
      expect(refusal.code).toBe("invalid_proxy_config");
      expect(refusal.message).toContain(configPath);
      expect(refusal.message).toContain("settings --clear-proxy");
      expect(refusal.message).not.toContain(secret);
    }
  });
});

describe("OperatorBroker machine-local proxy integration", () => {
  let sandboxDir: string;
  let profileDir: string;
  let origXdg: string | undefined;
  let origHome: string | undefined;
  let brokers: OperatorBroker[] = [];

  beforeEach(() => {
    sandboxDir = mkdtempSync(join(tmpdir(), "ts-broker-proxy-"));
    profileDir = join(sandboxDir, "chrome-profile");
    mkdirSync(profileDir, { recursive: true });
    origXdg = process.env.XDG_CONFIG_HOME;
    origHome = process.env.HOME;
    process.env.XDG_CONFIG_HOME = join(sandboxDir, "xdg");
    process.env.HOME = join(sandboxDir, "home");
    brokers = [];
  });

  afterEach(async () => {
    for (const broker of brokers.reverse()) {
      await broker.shutdown().catch(() => undefined);
    }
    vi.restoreAllMocks();
    if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = origXdg;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it("enforces precedence (input.proxy > sticky > proxy.json) across durable and ephemeral sessions", async () => {
    const receivedProxies: Array<{ proxy?: string; ephemeral?: boolean }> = [];
    const broker = new OperatorBroker({
      registryBaseUrl: "http://unused.test",
      defaultProfileDir: profileDir,
      pinDefaultProfileDir: true,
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

    const principal = { agentId: "test-agent", clientId: "test-client" };

    // 1. Machine default applies to durable profile and ephemeral session without pinning sticky-proxy.
    writeConfiguredProxy("socks5://donymac:1080");

    const s1 = await broker.open(principal, { serviceUrl: "https://example.test/" }, "req-1");
    await broker.closeSession(principal, { sessionId: s1.sessionId }, "req-1-close");
    expect(receivedProxies.at(-1)).toEqual({ proxy: "socks5://donymac:1080" });
    expect(peekStickyProxyForProfile(profileDir)).toBeNull();

    const sEphemeral = await broker.open(
      principal,
      {
        serviceUrl: "https://example.test/",
        ephemeral: true,
      },
      "req-2",
    );
    await broker.closeSession(principal, { sessionId: sEphemeral.sessionId }, "req-2-close");
    expect(receivedProxies.at(-1)).toEqual({
      proxy: "socks5://donymac:1080",
      ephemeral: true,
    });

    // 2. Durable profile sticky proxy overrides machine default.
    resolveStickyProxyForProfile(profileDir, "http://sticky-user:sticky-pw@sticky.example:8080");
    const sSticky = await broker.open(principal, { serviceUrl: "https://example.test/" }, "req-3");
    await broker.closeSession(principal, { sessionId: sSticky.sessionId }, "req-3-close");
    expect(receivedProxies.at(-1)).toEqual({
      proxy: "http://sticky-user:sticky-pw@sticky.example:8080",
    });

    // 3. Explicit input.proxy overrides both sticky and machine default.
    const sExplicit = await broker.open(
      principal,
      {
        serviceUrl: "https://example.test/",
        proxy: "http://explicit.example:9090",
      },
      "req-4",
    );
    await broker.closeSession(principal, { sessionId: sExplicit.sessionId }, "req-4-close");
    expect(receivedProxies.at(-1)).toEqual({
      proxy: "http://explicit.example:9090",
    });
  });

  it("fails closed on corrupt proxy.json instead of launching direct", async () => {
    const configPath = resolveProxyConfigPath();
    mkdirSync(join(sandboxDir, "xdg", "trusty-squire"), { recursive: true });
    writeFileSync(configPath, "{corrupt-json", "utf8");

    const factory = vi.fn(async () => await createMockDriver({}));
    const broker = new OperatorBroker({
      registryBaseUrl: "http://unused.test",
      defaultProfileDir: profileDir,
      pinDefaultProfileDir: true,
      squirewrightDriverFactory: factory,
    });
    brokers.push(broker);

    const principal = { agentId: "test-agent", clientId: "test-client" };
    await expect(
      broker.open(principal, { serviceUrl: "https://example.test/" }, "req-corrupt"),
    ).rejects.toMatchObject({
      name: "BrokerRefusal",
      code: "invalid_proxy_config",
    });
    expect(factory).not.toHaveBeenCalled();
  });

  it("picks up proxy.json updates and clears on the next shared-cell open after live sessions close", async () => {
    const launchCalls: Array<{
      proxy?: SquirewrightLaunchOptions["proxy"];
      defaultProxy?: SquirewrightLaunchOptions["defaultProxy"];
    }> = [];

    vi.spyOn(SquirewrightDriver, "launch").mockImplementation(async (options = {}) => {
      launchCalls.push({
        ...(options.proxy !== undefined ? { proxy: options.proxy } : {}),
        ...(options.defaultProxy !== undefined ? { defaultProxy: options.defaultProxy } : {}),
      });
      return await createMockDriver(options);
    });

    const broker = new OperatorBroker({
      registryBaseUrl: "http://unused.test",
      defaultProfileDir: profileDir,
      pinDefaultProfileDir: true,
    });
    brokers.push(broker);
    const principal = { agentId: "test-agent", clientId: "test-client" };

    // Session 1 launches under socks5://old:1080 without pinning sticky-proxy.
    writeConfiguredProxy("socks5://old:1080");
    const s1 = await broker.open(principal, { serviceUrl: "https://example.test/" }, "req-live-1");
    expect(launchCalls).toHaveLength(1);
    expect(launchCalls[0]).toEqual({
      defaultProxy: { server: "socks5://old:1080" },
    });
    expect(peekStickyProxyForProfile(profileDir)).toBeNull();

    // Update proxy.json while session 1 is still live.
    writeConfiguredProxy("socks5://new:1080");

    // Once session 1 closes, the shared cell tears down cleanly.
    await broker.closeSession(principal, { sessionId: s1.sessionId }, "req-live-1-close");

    // Session 2 launches fresh with the updated proxy.json.
    const s2 = await broker.open(principal, { serviceUrl: "https://example.test/" }, "req-live-2");
    expect(launchCalls).toHaveLength(2);
    expect(launchCalls[1]).toEqual({
      defaultProxy: { server: "socks5://new:1080" },
    });
    expect(peekStickyProxyForProfile(profileDir)).toBeNull();
    await broker.closeSession(principal, { sessionId: s2.sessionId }, "req-live-2-close");

    // Clear proxy.json and confirm session 3 returns to direct egress (no defaultProxy).
    clearConfiguredProxy();
    const s3 = await broker.open(principal, { serviceUrl: "https://example.test/" }, "req-live-3");
    expect(launchCalls).toHaveLength(3);
    expect(launchCalls[2]).toEqual({});
    await broker.closeSession(principal, { sessionId: s3.sessionId }, "req-live-3-close");
  });
});
