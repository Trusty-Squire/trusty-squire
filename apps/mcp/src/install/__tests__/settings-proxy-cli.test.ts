import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs, runCli } from "../cli.js";
import { readConfiguredProxy, resolveProxyConfigPath } from "../../bot/proxy-config.js";
import { openSessionStorage, type SessionData } from "../../session.js";

describe("settings CLI --proxy / --clear-proxy", () => {
  let sandboxDir: string;
  let origXdg: string | undefined;
  let origHome: string | undefined;
  let origIsTTY: boolean | undefined;

  beforeEach(() => {
    sandboxDir = mkdtempSync(join(tmpdir(), "ts-settings-proxy-cli-"));
    origXdg = process.env.XDG_CONFIG_HOME;
    origHome = process.env.HOME;
    origIsTTY = process.stdin.isTTY;
    process.env.XDG_CONFIG_HOME = join(sandboxDir, "xdg");
    process.env.HOME = join(sandboxDir, "home");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process.stdin, "isTTY", { value: origIsTTY, configurable: true });
    if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = origXdg;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it("parses valid settings proxy flags and rejects conflicting or invalid flags with exit 64", async () => {
    expect(parseArgs(["settings", "--proxy", "socks5://donymac:1080"])).toMatchObject({
      command: "settings",
      proxy: "socks5://donymac:1080",
    });
    expect(parseArgs(["settings", "--proxy=http://u:p@host:8080", "--target=claude-code"])).toMatchObject({
      command: "settings",
      target: "claude-code",
      proxy: "http://u:p@host:8080",
    });
    expect(parseArgs(["settings", "--clear-proxy"])).toMatchObject({
      command: "settings",
      clearProxy: true,
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
      throw new Error(`exit:${code}`);
    });

    // Conflicting --proxy and --clear-proxy
    await expect(
      runCli(["settings", "--proxy", "socks5://donymac:1080", "--clear-proxy"]),
    ).rejects.toThrow("exit:64");

    // Missing scheme
    await expect(runCli(["settings", "--proxy", "donymac:1080"])).rejects.toThrow("exit:64");

    // Unsupported scheme with credentials must never echo credentials
    const secret = "cli-proxy-secret-999";
    warn.mockClear();
    await expect(
      runCli(["settings", "--proxy", `ftp://alice:${secret}@donymac:21`]),
    ).rejects.toThrow("exit:64");
    const output = warn.mock.calls.map(([line]) => String(line ?? "")).join("\n");
    expect(output).not.toContain(secret);
    expect(output).not.toContain("alice");

    // Missing value
    await expect(runCli(["settings", "--proxy"])).rejects.toThrow("exit:64");
    expect(exit).toHaveBeenCalledWith(64);
  });

  it("writes and clears proxy.json directly without requiring --target or session.json", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // No session.json exists in the sandbox.
    await runCli(["settings", "--proxy", "http://alice:super-secret@donymac:8080"]);

    const configPath = resolveProxyConfigPath();
    expect(existsSync(configPath)).toBe(true);
    if (process.platform !== "win32") {
      expect((statSync(configPath).mode & 0o777).toString(8)).toBe("600");
    }
    expect(readConfiguredProxy()).toEqual({
      server: "http://donymac:8080",
      username: "alice",
      password: "super-secret",
    });

    const saveOutput = warn.mock.calls.map(([line]) => String(line ?? "")).join("\n");
    expect(saveOutput).toContain("http://donymac:8080 (authenticated)");
    expect(saveOutput).not.toContain("alice");
    expect(saveOutput).not.toContain("super-secret");

    // Clear without --target or session.json; idempotent on second run.
    warn.mockClear();
    await runCli(["settings", "--clear-proxy"]);
    expect(existsSync(configPath)).toBe(false);
    expect(readConfiguredProxy()).toBeNull();
    expect(warn.mock.calls.map(([line]) => String(line ?? "")).join("\n")).toContain(
      "Browser proxy cleared",
    );

    warn.mockClear();
    await runCli(["settings", "--clear-proxy"]);
    expect(warn.mock.calls.map(([line]) => String(line ?? "")).join("\n")).toContain(
      "already unset",
    );
  });

  it("supports combining --proxy and --target while keeping session.json free of proxy_url", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const storage = await openSessionStorage();
    const session: SessionData = {
      api_base_url: "https://api.example.test",
      saved_at: "2026-12-12T00:00:00.000Z",
      machine_token: "machine-tok",
      agent_session_token: "agent-tok",
      account_id: "acct_proxy_cli",
      consent_skillify_telemetry: true,
      consent_operator_inbox_otp: true,
    };
    await storage.write(session);

    await runCli([
      "settings",
      "--target=claude-code",
      "--proxy=socks5://donymac:1080",
    ]);

    expect(readConfiguredProxy()).toEqual({ server: "socks5://donymac:1080" });
    const rawSessionFile = readFileSync(storage.path, "utf8");
    expect(rawSessionFile).not.toContain("proxy_url");
    expect(rawSessionFile).not.toContain("donymac");

    const output = warn.mock.calls.map(([line]) => String(line ?? "")).join("\n");
    expect(output).toContain("Claude Code settings saved.");
    expect(output).toContain("socks5://donymac:1080");
  });

  it("documents --proxy and --clear-proxy in settings --help", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runCli(["settings", "--help"]);
    const output = warn.mock.calls.map(([line]) => String(line ?? "")).join("\n");
    expect(output).toContain("--proxy=<url>");
    expect(output).toContain("--clear-proxy");
  });
});
