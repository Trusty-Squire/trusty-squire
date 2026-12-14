vi.mock("../broker-service.js", () => ({ installBrokerService: vi.fn(async () => undefined) }));

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import chalk from "chalk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, waitForBrokerCeremony } from "../cli.js";
import { listenBroker } from "../../bot/broker/transport.js";
import type { CeremonyView } from "../../bot/broker/ceremony.js";
import { acquireProfileOperationGuard, profilePathIdentity } from "../../bot/profile.js";

const SHORT_URL = "https://trustysquire.ai/c/aB3dE5fG7h";
const CONFIRM_URL = "https://trustysquire.ai/install?token=setup-wait-1";

beforeAll(() => {
  chalk.level = 0;
});

describe("waitForBrokerCeremony (interactive TTY wait loop)", () => {
  const liveCeremony: Extract<CeremonyView, { state: "live" }> = {
    state: "live",
    confirm_url: CONFIRM_URL,
    browser_location: { kind: "virtual", url: SHORT_URL },
    reused: false,
  };

  it("polls until broker reports completed, prints ✓ Connected. (or configured agents), and returns connected", async () => {
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      warned.push(String(m ?? ""));
    });
    let polls = 0;
    try {
      const result = await waitForBrokerCeremony({
        profileDir: "/tmp/profile",
        ceremony: liveCeremony,
        pollIntervalMs: 5,
        pollCeremony: async () => {
          polls += 1;
          return polls < 3
            ? liveCeremony
            : {
                state: "settled",
                confirm_url: CONFIRM_URL,
                outcome: "completed",
                reason: "finished",
              };
        },
      });

      expect(result).toEqual({ outcome: "connected" });
      expect(polls).toBe(3);
      expect(warned[0]).toBe("Waiting for sign-in... (Ctrl-C to finish in background)");
      expect(warned[1]).toBe("✓ Connected.");

      warned.length = 0;
      const withAgents = await waitForBrokerCeremony({
        profileDir: "/tmp/profile",
        ceremony: liveCeremony,
        targetsLabel: "Claude Code, Cursor, Codex CLI",
        pollIntervalMs: 5,
        pollCeremony: async () => ({
          state: "settled",
          confirm_url: CONFIRM_URL,
          outcome: "completed",
          reason: "finished",
        }),
      });
      expect(withAgents).toEqual({ outcome: "connected" });
      expect(warned[1]).toBe("✓ Connected — configured Claude Code, Cursor, Codex CLI.");
    } finally {
      warn.mockRestore();
    }
  });

  it("never reports connected when a joined ceremony disappears or expires without Finish", async () => {
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      warned.push(String(m ?? ""));
    });
    try {
      const expired = await waitForBrokerCeremony({
        profileDir: "/tmp/profile",
        ceremony: { ...liveCeremony, reused: true },
        pollIntervalMs: 5,
        pollCeremony: async () => ({
          state: "settled",
          confirm_url: CONFIRM_URL,
          outcome: "expired",
          reason: "the install link expired",
        }),
      });
      expect(expired).toEqual({ outcome: "expired", reason: "the install link expired" });

      const vanished = await waitForBrokerCeremony({
        profileDir: "/tmp/profile",
        ceremony: { ...liveCeremony, reused: true },
        pollIntervalMs: 5,
        pollCeremony: async () => ({ state: "none" }),
      });
      expect(vanished.outcome).toBe("expired");
      expect(warned.join("\n")).not.toContain("✓ Connected");
    } finally {
      warn.mockRestore();
    }
  });

  it("reports failed with broker reason when session or agent-config write fails", async () => {
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      warned.push(String(m ?? ""));
    });
    try {
      const result = await waitForBrokerCeremony({
        profileDir: "/tmp/profile",
        ceremony: liveCeremony,
        pollIntervalMs: 5,
        pollCeremony: async () => ({
          state: "settled",
          confirm_url: CONFIRM_URL,
          outcome: "failed",
          reason: "EACCES claude.json",
        }),
      });
      expect(result).toEqual({ outcome: "failed", reason: "EACCES claude.json" });
      expect(warned.join("\n")).not.toContain("✓ Connected");
    } finally {
      warn.mockRestore();
    }
  });

  it("detaches promptly on SIGINT during an in-flight broker poll, closes the client connection, and leaves the broker ceremony live", async () => {
    const socketRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ts-sigint-poll-"));
    const socket = path.join(socketRoot, "b.sock");
    let pollStarted!: () => void;
    const pollInFlight = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    let releasePendingPoll!: () => void;
    let disconnected = false;
    let ceremonyStillLive = true;

    const broker = await listenBroker(socket, {
      connected: async () => undefined,
      call: async (_principal, method, params) => {
        if (method === "ceremony" && params.action === "get") {
          pollStarted();
          // Deliberately leave this poll pending so SIGINT fires mid-RPC.
          await new Promise<void>((resolve) => {
            releasePendingPoll = resolve;
          });
          return liveCeremony;
        }
        if (method === "ceremony" && params.action === "stop") {
          ceremonyStillLive = false;
        }
        return { closed: true };
      },
      disconnect: async () => {
        disconnected = true;
      },
    });

    vi.stubEnv("TRUSTY_SQUIRE_BROKER_SOCKET", socket);
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      warned.push(String(m ?? ""));
    });
    try {
      const startedAt = Date.now();
      const waitPromise = waitForBrokerCeremony({
        profileDir: socketRoot,
        ceremony: liveCeremony,
        pollIntervalMs: 5_000,
      });

      await pollInFlight;
      // Emit SIGINT while the broker's `ceremony get` RPC is still pending!
      process.emit("SIGINT");

      const result = await waitPromise;
      const elapsedMs = Date.now() - startedAt;
      expect(result).toEqual({ outcome: "detached" });
      expect(elapsedMs).toBeLessThan(1_000);
      expect(warned[0]).toBe("Waiting for sign-in... (Ctrl-C to finish in background)");
      expect(warned[1]).toContain("Detached — sign-in stays active");
      // The CLI closed its own socket connection promptly while leaving the broker ceremony untouched.
      await vi.waitFor(() => expect(disconnected).toBe(true), { timeout: 1_000 });
      expect(ceremonyStillLive).toBe(true);
    } finally {
      releasePendingPoll?.();
      warn.mockRestore();
      vi.unstubAllEnvs();
      await broker.close();
      await fs.rm(socketRoot, { recursive: true, force: true });
    }
  });

  it("closes the CLI socket promptly on SIGINT even when the broker's close reply stalls during release", async () => {
    const socketRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ts-sigint-close-"));
    const socket = path.join(socketRoot, "b.sock");
    let closeEntered!: () => void;
    const closeInFlight = new Promise<void>((resolve) => {
      closeEntered = resolve;
    });
    let releaseStalledClose!: () => void;
    let disconnected = false;

    const broker = await listenBroker(socket, {
      connected: async () => undefined,
      call: async (_principal, method, params) => {
        if (method === "ceremony" && params.action === "get") {
          return liveCeremony;
        }
        if (method === "close") {
          closeEntered();
          // Deliberately stall the close reply so SIGINT arrives during client.release().
          await new Promise<void>((resolve) => {
            releaseStalledClose = resolve;
          });
          return { closed: true };
        }
        return { closed: true };
      },
      disconnect: async () => {
        disconnected = true;
      },
    });

    vi.stubEnv("TRUSTY_SQUIRE_BROKER_SOCKET", socket);
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      warned.push(String(m ?? ""));
    });
    try {
      const waitPromise = waitForBrokerCeremony({
        profileDir: socketRoot,
        ceremony: liveCeremony,
        pollIntervalMs: 5_000,
      });

      await closeInFlight;
      const sigintAt = Date.now();
      process.emit("SIGINT");

      const result = await waitPromise;
      expect(result).toEqual({ outcome: "detached" });
      expect(Date.now() - sigintAt).toBeLessThan(1_000);
      expect(warned[1]).toContain("Detached — sign-in stays active");
      // The abort listener must stay active through client.release() so the socket
      // closes promptly instead of remaining open while close is stalled.
      await vi.waitFor(() => expect(disconnected).toBe(true), { timeout: 1_000 });
    } finally {
      releaseStalledClose?.();
      warn.mockRestore();
      vi.unstubAllEnvs();
      await broker.close();
      await fs.rm(socketRoot, { recursive: true, force: true });
    }
  });
});

describe("connect CLI trimmed output + TTY wait gating", () => {
  let tmpHome: string;
  let socketRoot: string;
  let profileDir: string;
  let originalHome: string | undefined;
  let originalXdg: string | undefined;
  let origStdinTTY: boolean | undefined;
  let origStdoutTTY: boolean | undefined;
  let broker: { close: () => Promise<void> } | undefined;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    originalXdg = process.env.XDG_CONFIG_HOME;
    origStdinTTY = process.stdin.isTTY;
    origStdoutTTY = process.stdout.isTTY;
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "ts-connect-polish-home-"));
    socketRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ts-connect-polish-sock-"));
    profileDir = profilePathIdentity(path.join(tmpHome, ".trusty-squire", "chrome-profile"));
    process.env.HOME = tmpHome;
    process.env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
    vi.stubEnv("TRUSTY_SQUIRE_PROFILE_DIR", profileDir);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/v1/install")) {
          return new Response(JSON.stringify({ machine_token: "tsm_test_12345678" }), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/v1/mcp/install/initiate")) {
          return new Response(
            JSON.stringify({
              setup_code: "setup-wait-1",
              confirm_url: CONFIRM_URL,
              expires_at: new Date(Date.now() + 600_000).toISOString(),
              handoff_capability: "cap-secret",
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ status: "claimed" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
  });

  afterEach(async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: origStdinTTY, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: origStdoutTTY, configurable: true });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await broker?.close();
    broker = undefined;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(socketRoot, { recursive: true, force: true });
  });

  async function startFakeCeremonyBroker(
    onGet?: (count: number, params: Record<string, unknown>) => Promise<CeremonyView>,
    options: { joinLive?: boolean; requests?: Record<string, unknown>[] } = {},
  ) {
    const actions: string[] = [];
    let getCount = 0;
    const socket = path.join(socketRoot, "b.sock");
    broker = await listenBroker(socket, {
      connected: async () => undefined,
      call: async (_principal, method, params) => {
        if (method === "ceremony") {
          const action = String(params.action ?? "");
          actions.push(action);
          options.requests?.push(params);
          if (action === "join") {
            return options.joinLive
              ? {
                  state: "live",
                  confirm_url: CONFIRM_URL,
                  browser_location: { kind: "virtual", url: SHORT_URL },
                  reused: true,
                }
              : { state: "none" };
          }
          if (action === "start") {
            return {
              state: "live",
              confirm_url: CONFIRM_URL,
              browser_location: { kind: "virtual", url: SHORT_URL },
              reused: false,
            };
          }
          if (action === "get") {
            getCount += 1;
            return onGet
              ? await onGet(getCount, params)
              : {
                  state: "live",
                  confirm_url: CONFIRM_URL,
                  browser_location: { kind: "virtual", url: SHORT_URL },
                  reused: false,
                };
          }
        }
        return { closed: true };
      },
      disconnect: async () => undefined,
    });
    vi.stubEnv("TRUSTY_SQUIRE_BROKER_SOCKET", socket);
    return actions;
  }

  function setTty(interactive: boolean): void {
    Object.defineProperty(process.stdin, "isTTY", { value: interactive, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: interactive, configurable: true });
  }

  it.each([
    { label: "non-TTY", tty: false, flags: {} },
    { label: "--no-wait in TTY", tty: true, flags: { noWait: true } },
    { label: "--json in TTY", tty: true, flags: { json: true, noInteractive: true } },
  ])("returns immediately without waiting for $label and prints trimmed unboxed output", async ({
    tty,
    flags,
  }) => {
    setTty(tty);
    const actions = await startFakeCeremonyBroker();
    const lines: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      lines.push(String(m ?? ""));
    });
    const error = vi.spyOn(console, "error").mockImplementation((m?: unknown) => {
      lines.push(String(m ?? ""));
    });
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await connect({
        command: "connect",
        target: "claude-code",
        apiBase: "https://api.example.test",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
        ...flags,
      });
    } finally {
      stderrWrite.mockRestore();
      stdoutWrite.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }

    expect(actions).not.toContain("get");
    const output = lines.join("\n");
    expect(output).toContain("\nTrusty Squire\n");
    expect(output).not.toContain("Trusty Squire ·");
    expect(output).not.toContain("Starting sign-in");
    expect(output).toContain(`Open to sign in (single-use):\n\n${SHORT_URL}\n`);
    expect(output.split("\n")).toContain(SHORT_URL);
    expect(output).not.toContain("Waiting for sign-in");
    expect(output).not.toMatch(/machine token/i);
    expect(output).not.toMatch(/browser service/i);
    expect(output).not.toContain("--skip-browser");
    expect(output).not.toMatch(/[┌┐└┘│]/);
    if (!tty || flags.json) {
      const rawStderr = stderrWrite.mock.calls.map((c) => String(c[0] ?? "")).join("");
      expect(rawStderr).not.toContain("\x1b[?7h");
      expect(rawStderr).not.toContain("\x1b[?25l");
    }
  });

  it("uses the legacy provider logout request when the installed broker lacks relogin support", async () => {
    setTty(false);
    const requests: Record<string, unknown>[] = [];
    await startFakeCeremonyBroker(undefined, { requests });
    // A running Chrome owns this profile. The older broker must sign out in its tab.
    const lease = acquireProfileOperationGuard(profileDir);
    try {
      await connect({
        command: "connect",
        target: "claude-code",
        apiBase: "https://api.example.test",
        skipBrowser: false,
        forceRelogin: true,
        forceReloginProvider: "google",
        noRegistry: false,
        noInteractive: true,
      });
    } finally {
      lease.release();
    }
    expect(requests).toEqual([
      { action: "join", agentConfigs: [] },
      expect.objectContaining({ action: "start", forceReloginProviders: ["google"] }),
    ]);
    expect(requests[1]).not.toHaveProperty("forceRelogin");
  });

  it("waits interactively in a TTY and matches the exact verbatim output contract", async () => {
    setTty(true);
    const origStderrTTY = process.stderr.isTTY;
    Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
    let observedConfirmUrl: unknown;
    const actions = await startFakeCeremonyBroker(async (_count, params) => {
      observedConfirmUrl = params.confirmUrl;
      return {
        state: "settled",
        confirm_url: CONFIRM_URL,
        outcome: "completed",
        reason: "finished",
      };
    });

    const lines: string[] = [];
    const stderrRaw: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      lines.push(String(m ?? ""));
    });
    const error = vi.spyOn(console, "error").mockImplementation((m?: unknown) => {
      lines.push(String(m ?? ""));
    });
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrRaw.push(String(chunk));
      return true;
    });
    try {
      await connect({
        command: "connect",
        target: "claude-code",
        apiBase: "https://api.example.test",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });
    } finally {
      Object.defineProperty(process.stderr, "isTTY", { value: origStderrTTY, configurable: true });
      stderrWrite.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }

    expect(actions).toContain("get");
    expect(observedConfirmUrl).toBe(CONFIRM_URL);
    expect(stderrRaw.join("")).toContain("\x1b[?7h");
    const output = lines.join("\n").trim();
    expect(output).toBe(
      [
        "Trusty Squire",
        "",
        "Open to sign in (single-use):",
        "",
        SHORT_URL,
        "",
        "Waiting for sign-in... (Ctrl-C to finish in background)",
        "✓ Connected — configured Claude Code.",
      ].join("\n"),
    );
  });

  it("prints ✓ Connected. when zero agents were auto-detected", async () => {
    setTty(true);
    const origPath = process.env.PATH;
    process.env.PATH = "";
    await startFakeCeremonyBroker(async () => ({
      state: "settled",
      confirm_url: CONFIRM_URL,
      outcome: "completed",
      reason: "finished",
    }));

    const lines: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      lines.push(String(m ?? ""));
    });
    const error = vi.spyOn(console, "error").mockImplementation((m?: unknown) => {
      lines.push(String(m ?? ""));
    });
    try {
      await connect({
        command: "connect",
        apiBase: "https://api.example.test",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });
    } finally {
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
      error.mockRestore();
      warn.mockRestore();
    }

    const output = lines.join("\n");
    expect(output).toContain("✓ Connected.");
    expect(output).not.toContain("configured this machine");
  });

  it("exits 1 when a joined ceremony expires after claim without Finish even if an older local session exists", async () => {
    setTty(true);
    const sessionDir = path.join(process.env.XDG_CONFIG_HOME!, "trusty-squire");
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.writeFile(
      path.join(sessionDir, "session.json"),
      JSON.stringify({
        api_base_url: "https://api.example.test",
        saved_at: "2026-12-01T00:00:00.000Z",
        machine_token: "tsm_old",
        agent_session_token: "ts_agent_old",
        account_id: "acct_old",
      }),
    );
    await startFakeCeremonyBroker(
      async () => ({
        state: "settled",
        confirm_url: CONFIRM_URL,
        outcome: "expired",
        reason: "the install link expired",
      }),
      { joinLive: true },
    );

    const lines: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      lines.push(String(m ?? ""));
    });
    const error = vi.spyOn(console, "error").mockImplementation((m?: unknown) => {
      lines.push(String(m ?? ""));
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
      throw new Error(`exit:${code}`);
    });
    try {
      await expect(
        connect({
          command: "connect",
          target: "claude-code",
          apiBase: "https://api.example.test",
          skipBrowser: false,
          forceRelogin: false,
          noRegistry: false,
          noInteractive: false,
        }),
      ).rejects.toThrow("exit:1");
    } finally {
      exit.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }

    const output = lines.join("\n");
    expect(output).toContain("Sign-in expired");
    expect(output).not.toContain("✓ Connected");
  });

  it("exits 1 with broker failure reason when session or agent-config write fails", async () => {
    setTty(true);
    await startFakeCeremonyBroker(async () => ({
      state: "settled",
      confirm_url: CONFIRM_URL,
      outcome: "failed",
      reason: "EACCES claude.json",
    }));

    const lines: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      lines.push(String(m ?? ""));
    });
    const error = vi.spyOn(console, "error").mockImplementation((m?: unknown) => {
      lines.push(String(m ?? ""));
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
      throw new Error(`exit:${code}`);
    });
    try {
      await expect(
        connect({
          command: "connect",
          target: "claude-code",
          apiBase: "https://api.example.test",
          skipBrowser: false,
          forceRelogin: false,
          noRegistry: false,
          noInteractive: false,
        }),
      ).rejects.toThrow("exit:1");
    } finally {
      exit.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }

    const output = lines.join("\n");
    expect(output).toContain("Sign-in failed: EACCES claude.json");
    expect(output).not.toContain("✓ Connected");
  });
});
