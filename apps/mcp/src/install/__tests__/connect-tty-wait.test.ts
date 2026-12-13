vi.mock("../broker-service.js", () => ({ installBrokerService: vi.fn(async () => undefined) }));

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import chalk from "chalk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, waitForBrokerCeremony } from "../cli.js";
import { listenBroker } from "../../bot/broker/transport.js";
import type { CeremonyView } from "../../bot/broker/ceremony.js";
import { profilePathIdentity } from "../../bot/profile.js";
import type { SessionData } from "../../session.js";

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

  it("polls until settled, prints ✓ Connected, and returns connected when a new session lands", async () => {
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      warned.push(String(m ?? ""));
    });
    let polls = 0;
    const savedSession: SessionData = {
      api_base_url: "https://api.example.test",
      saved_at: "2026-12-13T18:10:00.000Z",
      machine_token: "tsm_new",
      agent_session_token: "ts_agent_new",
      account_id: "acct_1",
    };
    try {
      const outcome = await waitForBrokerCeremony({
        apiBase: "https://api.example.test",
        profileDir: "/tmp/profile",
        ceremony: liveCeremony,
        beforeSession: null,
        expectedMachineToken: "tsm_new",
        pollIntervalMs: 5,
        pollCeremony: async () => {
          polls += 1;
          return polls < 3 ? liveCeremony : { state: "none" };
        },
        readSession: async () => savedSession,
      });

      expect(outcome).toBe("connected");
      expect(polls).toBe(3);
      expect(warned[0]).toBe("Waiting for sign-in... (Ctrl-C to finish in background)");
      expect(warned[1]).toBe("✓ Connected");
    } finally {
      warn.mockRestore();
    }
  });

  it("returns expired when the broker settles without writing a new session", async () => {
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      warned.push(String(m ?? ""));
    });
    const oldSession: SessionData = {
      api_base_url: "https://api.example.test",
      saved_at: "2026-12-12T00:00:00.000Z",
      machine_token: "tsm_old",
      agent_session_token: "ts_agent_old",
      account_id: "acct_old",
    };
    try {
      const outcome = await waitForBrokerCeremony({
        apiBase: "https://api.example.test",
        profileDir: "/tmp/profile",
        ceremony: liveCeremony,
        beforeSession: oldSession,
        expectedMachineToken: "tsm_new",
        pollIntervalMs: 5,
        pollCeremony: async () => ({ state: "none" }),
        readSession: async () => oldSession,
      });

      expect(outcome).toBe("expired");
      expect(warned).toEqual(["Waiting for sign-in... (Ctrl-C to finish in background)"]);
    } finally {
      warn.mockRestore();
    }
  });

  it("detaches cleanly on SIGINT without stopping the broker ceremony", async () => {
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((m?: unknown) => {
      warned.push(String(m ?? ""));
    });
    let polls = 0;
    try {
      const waitPromise = waitForBrokerCeremony({
        apiBase: "https://api.example.test",
        profileDir: "/tmp/profile",
        ceremony: liveCeremony,
        beforeSession: null,
        pollIntervalMs: 5_000,
        pollCeremony: async () => {
          polls += 1;
          if (polls === 1) {
            setTimeout(() => {
              process.emit("SIGINT");
            }, 10);
          }
          return liveCeremony;
        },
        readSession: async () => null,
      });

      const outcome = await waitPromise;
      expect(outcome).toBe("detached");
      expect(warned[0]).toBe("Waiting for sign-in... (Ctrl-C to finish in background)");
      expect(warned[1]).toContain("Detached — sign-in stays active");
    } finally {
      warn.mockRestore();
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
        return new Response(JSON.stringify({ status: "pending" }), {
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

  async function startFakeCeremonyBroker(onGet?: (count: number) => Promise<CeremonyView>) {
    const actions: string[] = [];
    let getCount = 0;
    const socket = path.join(socketRoot, "b.sock");
    broker = await listenBroker(socket, {
      connected: async () => undefined,
      call: async (_principal, method, params) => {
        if (method === "ceremony") {
          const action = String(params.action ?? "");
          actions.push(action);
          if (action === "join") return { state: "none" };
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
              ? await onGet(getCount)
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
      stdoutWrite.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }

    expect(actions).not.toContain("get");
    const output = lines.join("\n");
    expect(output).toContain("Trusty Squire · Claude Code");
    expect(output.split("\n")).toContain(SHORT_URL);
    expect(output).not.toContain("Waiting for sign-in");
    expect(output).not.toMatch(/machine token/i);
    expect(output).not.toMatch(/browser service/i);
    expect(output).not.toContain("--skip-browser");
    expect(output).not.toMatch(/[┌┐└┘│]/);
  });

  it("waits interactively in a TTY and prints ✓ Connected once the broker writes the session and closes", async () => {
    setTty(true);
    const sessionDir = path.join(process.env.XDG_CONFIG_HOME!, "trusty-squire");
    const actions = await startFakeCeremonyBroker(async () => {
      await fs.mkdir(sessionDir, { recursive: true });
      await fs.writeFile(
        path.join(sessionDir, "session.json"),
        JSON.stringify({
          api_base_url: "https://api.example.test",
          saved_at: new Date().toISOString(),
          machine_token: "tsm_test_12345678",
          agent_session_token: "ts_agent_done",
          account_id: "acct_done",
        }),
      );
      return { state: "none" };
    });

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
        target: "claude-code",
        apiBase: "https://api.example.test",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }

    expect(actions).toContain("get");
    const output = lines.join("\n");
    expect(output).toContain("Trusty Squire · Claude Code");
    expect(output.split("\n")).toContain(SHORT_URL);
    expect(output).toContain("Waiting for sign-in... (Ctrl-C to finish in background)");
    expect(output).toContain("✓ Connected");
  });

  it("exits 1 with a concise error in interactive TTY when the ceremony expires without a session", async () => {
    setTty(true);
    await startFakeCeremonyBroker(async () => ({ state: "none" }));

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
  });
});
