vi.mock("../install/broker-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof BrokerServiceModule>()),
  installBrokerService: vi.fn(async () => undefined),
}));
// E2E #3 — the install CLI works against the five host agents users
// commonly run: claude-code, codex, goose, cursor, opencode. For each target,
// this test:
//   1. Runs the same connect() entrypoint runCli dispatches to.
//   2. Mocks the external dependencies (API handshake + ASN detection
//      + OAuth login) so the test is hermetic.
//   3. Sandboxes HOME to a tmpdir so the writeConfig step lands in
//      a throwaway directory and never touches the user's real config.
//   4. Asserts the agent's config file is created at the agent's
//      `config_path()` and contains a `squire` MCP server entry.
//
// Per-target write semantics (JSON for claude-code/cursor/cline, JSONC
// for opencode, YAML for goose, TOML for codex) are covered by agents.test.ts.
// This file proves the install pipeline drives the right writer for
// each --target value.

import { promises as fs } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirm } from "@clack/prompts";
import { parse as parseJsonc } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import type * as BotModule from "../bot/index.js";
import type * as GoogleLoginModule from "../bot/google-login.js";
import type * as LoginStateModule from "../bot/login-state.js";
import type * as ProfileModule from "../bot/profile.js";
import type * as BrokerServiceModule from "../install/broker-service.js";

// Module-level mocks for the install pipeline's external collaborators.
// Hoisted by vitest before the install/cli.js import below, so the
// connect() function sees the mocked versions.

vi.mock("@clack/prompts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clack/prompts")>();
  return { ...actual, confirm: vi.fn(actual.confirm) };
});

vi.mock("../api-client.js", () => ({
  // Canned install handshake — pretend the API issued a machine token
  // immediately and the user confirmed in the browser within ms.
  issueMachineToken: vi.fn(async () => ({
    machine_token: "tsm_test_machine_token",
  })),
  installInitiate: vi.fn(async () => ({
    setup_code: "test_setup_code",
    confirm_url: "https://test.invalid/install?token=test_setup_code",
    expires_at: new Date(Date.now() + 600_000).toISOString(),
  })),
  installPoll: vi.fn(async () => ({
    status: "claimed" as const,
    agent_session_token: "ts_agent_test_token",
    account_id: "acct_test",
  })),
}));

// `--skip-browser` hands the URL to the machine's default browser. Stubbed so
// the suite neither spawns one nor depends on whether this host can.
vi.mock("open", () => ({ default: vi.fn(async () => undefined) }));

vi.mock("../bot/index.js", async () => {
  // Preserve the real exports the install CLI uses for typing while
  // stubbing the network-hitting detectAsn.
  const actual = await vi.importActual<typeof BotModule>("../bot/index.js");
  return {
    ...actual,
    detectAsn: vi.fn(async () => null),
  };
});

// Stub the network-hitting `ensureOAuthSession` but preserve every
// other export (the wider bot module re-imports things like
// `scopesAreBasic` from this file).
vi.mock("../bot/google-login.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GoogleLoginModule>();
  return {
    ...actual,
    ensureOAuthSession: vi.fn(async () => ({ status: "logged_in" as const })),
    // --skip-browser probes provider cookies through
    // probeProviderSessionsAfterCeremony, whose own default reaches
    // detectActiveProviderSessions and launches a REAL persistent-context
    // Chrome on the bot profile. In a test that contends with any running
    // browser (e.g. a concurrent housekeeper harvest holding the profile
    // lock) it blocks ~15s + retries and times the suite out. An e2e must not
    // launch a real browser — stub the function the gate actually calls, not
    // only the one underneath it: a `...actual` spread hands back the REAL
    // probe, which resolves its default against the real module binding and
    // never sees a mocked export.
    detectActiveProviderSessions: vi.fn(async () => ["google"] as const),
    detectProviderSessionsFromProfile: vi.fn(actual.detectProviderSessionsFromProfile),
    probeProviderSessionsAfterCeremony: vi.fn(async () => ["google"] as const),
    confirmLiveGoogleProviderSnapshot: vi.fn(async (_profile, providers) => providers),
    // The broker daemon's ceremony. beforeEach installs an emulation of the
    // daemon: it lands the claim through the real finalize step.
    requestBrokerCeremony: vi.fn(),
  };
});

vi.mock("../bot/login-state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof LoginStateModule>();
  return {
    ...actual,
    clearBrowserProfile: vi.fn(),
    clearProviderCookies: vi.fn(async () => true),
  };
});

vi.mock("../bot/profile.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ProfileModule>();
  return {
    ...actual,
    // This suite verifies config writes, not contention against the user's live profile.
    withProfileOperationGuard: vi.fn(
      async <T>(_profileDir: string, fn: () => Promise<T>): Promise<T> => fn(),
    ),
  };
});

// Imported after the vi.mock calls so connect() sees the mocks. The
// install/cli.ts module pulls in api-client + bot at top level, so
// this ordering is load-bearing.
import {
  confirmLiveGoogleProviderSnapshot,
  detectProviderSessionsFromProfile,
  probeProviderSessionsAfterCeremony,
  requestBrokerCeremony,
} from "../bot/google-login.js";
import {
  prepareCeremonyRelogin,
  type CeremonyRequest,
  type CeremonyView,
} from "../bot/broker/ceremony.js";
import { finalizeCeremonyClaim, resolveServerLaunch } from "../install/ceremony-finalize.js";
import { clearBrowserProfile, clearProviderCookies } from "../bot/login-state.js";
import { ProfileBusyError } from "../bot/profile.js";
import { profileDeviceAnchor } from "../bot/profile.js";
import {
  brokerAccountBindingPath,
  readBrokerAccountBinding,
} from "../bot/broker/account-binding.js";
import { readBrokerUnitMarkerSync, writeBrokerUnitMarker } from "../bot/broker/managed-marker.js";
import { brokerConnectionTarget } from "../bot/broker/discovery.js";
import { BrokerRefusal } from "../bot/broker/refusal.js";
import { installInitiate, installPoll, issueMachineToken } from "../api-client.js";
import { captureMachineChannel } from "./machine-channel.js";
import { installBrokerService, rebindBrokerProfileAccount } from "../install/broker-service.js";
import { connect, parseArgs, settings } from "../install/cli.js";
import { AGENTS, bundledSkillPath } from "../install/agents.js";
import { openSessionStorage } from "../session.js";
import { VERSION } from "../version.js";
import { nativeLaunchSpecFromInstalledConfig } from "../../scripts/native-launch-diagnostics.mjs";

const TARGETS = [
  "claude-code",
  "codex",
  "goose",
  "cursor",
  "hermes",
  "opencode",
  "cline",
  "continue",
] as const;

let originalHome: string | undefined;
let originalXdg: string | undefined;
let originalOpenCodeConfig: string | undefined;
let tmpHome: string;

type ParsedSquireConfig = {
  command: unknown;
  args: unknown;
  env: unknown;
};

function asRecord(value: unknown, label: string): Record<string, unknown> {
  expect(value, `${label} should be an object`).toSatisfy(
    (candidate) => candidate !== null && typeof candidate === "object" && !Array.isArray(candidate),
  );
  return value as Record<string, unknown>;
}

async function readSquireConfig(target: (typeof TARGETS)[number]): Promise<ParsedSquireConfig> {
  const raw = await fs.readFile(AGENTS[target].config_path(), "utf8");
  switch (target) {
    case "claude-code":
    case "cursor":
    case "cline": {
      const root = asRecord(JSON.parse(raw), `${target} config`);
      const squire = asRecord(asRecord(root.mcpServers, `${target} mcpServers`).squire, "squire");
      return { command: squire.command, args: squire.args, env: squire.env };
    }
    case "continue": {
      const root = asRecord(parseYaml(raw), "continue config");
      const servers = root.mcpServers;
      if (!Array.isArray(servers)) throw new Error("continue mcpServers must be an array");
      const squire = asRecord(
        servers.find((entry) => asRecord(entry, "continue entry").name === "squire"),
        "squire",
      );
      return { command: squire.command, args: squire.args, env: squire.env };
    }
    case "codex": {
      const root = asRecord(parseToml(raw), "codex config");
      const squire = asRecord(asRecord(root.mcp_servers, "codex mcp_servers").squire, "squire");
      return { command: squire.command, args: squire.args, env: squire.env };
    }
    case "goose": {
      const root = asRecord(parseYaml(raw), "goose config");
      const squire = asRecord(asRecord(root.extensions, "goose extensions").squire, "squire");
      return { command: squire.cmd, args: squire.args, env: squire.envs };
    }
    case "hermes": {
      const root = asRecord(parseYaml(raw), "hermes config");
      const squire = asRecord(asRecord(root.mcp_servers, "hermes mcp_servers").squire, "squire");
      return { command: squire.command, args: squire.args, env: squire.env };
    }
    case "opencode": {
      const root = asRecord(parseJsonc(raw), "opencode config");
      const squire = asRecord(asRecord(root.mcp, "opencode mcp").squire, "squire");
      expect(squire.command, "opencode squire command should be an array").toSatisfy(Array.isArray);
      const [command, ...args] = squire.command as unknown[];
      return { command, args, env: squire.environment };
    }
  }
}

function expectSquireConfig(
  config: ParsedSquireConfig,
  target: (typeof TARGETS)[number],
  registryEnabled: boolean,
  accountId = "acct_test",
  profileDir = process.env.TRUSTY_SQUIRE_PROFILE_DIR,
): void {
  const launch = resolveServerLaunch();
  expect(launch).toEqual({ command: "npx", args: ["-y", "@trusty-squire/mcp@latest", "server"] });
  expect(config.command).toBe(launch.command);
  expect(config.args).toEqual(launch.args);
  if (
    typeof config.command !== "string" ||
    !Array.isArray(config.args) ||
    !config.args.every((arg): arg is string => typeof arg === "string")
  ) {
    throw new Error(`${target}: installed launch is not executable`);
  }
  expect(
    nativeLaunchSpecFromInstalledConfig({ command: config.command, args: config.args }, VERSION),
  ).toEqual({ command: launch.command, args: launch.args, expectedVersion: VERSION });
  const env = asRecord(config.env, `${target} squire environment`);
  expect(env).toMatchObject({
    TRUSTY_SQUIRE_AGENT_IDENTITY: target,
    TRUSTY_SQUIRE_ACCOUNT_ID: accountId,
    TRUSTY_SQUIRE_PROFILE_DIR: profileDir,
  });
  if (registryEnabled) {
    expect(env).toMatchObject({ TRUSTY_SQUIRE_REGISTRY_URL: "https://registry.trustysquire.ai" });
  } else {
    expect(env).not.toHaveProperty("TRUSTY_SQUIRE_REGISTRY_URL");
  }
}

const TUNNEL_URL = "https://tunnel.invalid/#p=secret";

// What the broker daemon does with a start: open the window, and — the moment
// /status delivers the claim — write the session and the host agent config
// with the plan connect sent. Here the claim is delivered at once.
async function emulateBrokerCeremony(
  profileDir: string,
  request: CeremonyRequest,
): Promise<CeremonyView> {
  if (request.action !== "start") return { state: "none", brokerRelogin: true };
  const logout = request.forceRelogin
    ? await prepareCeremonyRelogin(profileDir, request.forceRelogin)
    : [];
  const status = await installPoll(request.apiBase, request.setupCode);
  if (status.status === "claimed" && status.agent_session_token !== undefined) {
    await finalizeCeremonyClaim(
      request.finalize,
      {
        token: status.agent_session_token,
        account_id: status.account_id ?? "",
        ...(status.install_preferences !== undefined
          ? { preferences: status.install_preferences }
          : {}),
      },
      profileDir,
    );
  }
  return {
    state: "live",
    confirm_url: request.confirmUrl,
    ...(logout.length ? { deferredRelogin: true as const } : {}),
    browser_location:
      request.skipBrowser === true ? { kind: "none" } : { kind: "virtual", url: TUNNEL_URL },
    reused: false,
  };
}

function lastCeremonyStart(): Extract<CeremonyRequest, { action: "start" }> {
  const call = vi
    .mocked(requestBrokerCeremony)
    .mock.calls.map(([, request]) => request)
    .filter((request) => request.action === "start")
    .at(-1);
  if (call === undefined || call.action !== "start") throw new Error("no ceremony start");
  return call;
}

// A start the broker refuses; the live-ceremony read before it still answers.
function refuseCeremonyStart(error: Error): void {
  vi.mocked(requestBrokerCeremony).mockImplementation(async (profileDir, request) => {
    if (request.action === "start") throw error;
    return await emulateBrokerCeremony(profileDir, request);
  });
}

beforeEach(async () => {
  vi.mocked(requestBrokerCeremony).mockReset();
  vi.mocked(requestBrokerCeremony).mockImplementation(emulateBrokerCeremony);
  originalHome = process.env.HOME;
  originalXdg = process.env.XDG_CONFIG_HOME;
  originalOpenCodeConfig = process.env.OPENCODE_CONFIG;
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "ts-install-e2e-"));
  process.env.HOME = tmpHome;
  // Some session-storage code paths read XDG_CONFIG_HOME directly —
  // re-anchor that too so nothing escapes the sandbox.
  process.env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
  delete process.env.OPENCODE_CONFIG;
});

afterEach(async () => {
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  if (originalXdg !== undefined) process.env.XDG_CONFIG_HOME = originalXdg;
  else delete process.env.XDG_CONFIG_HOME;
  if (originalOpenCodeConfig !== undefined) {
    process.env.OPENCODE_CONFIG = originalOpenCodeConfig;
  } else {
    delete process.env.OPENCODE_CONFIG;
  }
  await fs.rm(tmpHome, { recursive: true, force: true });
});

it("reports service startup failure before enrollment or config publication", async () => {
  vi.mocked(installBrokerService).mockRejectedValueOnce(
    new Error("Broker not running after user service startup"),
  );
  vi.mocked(installInitiate).mockClear();
  const channel = captureMachineChannel();
  try {
    await expect(
      connect({
        command: "connect",
        target: "codex",
        apiBase: "https://test.invalid",
        skipBrowser: true,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: true,
        json: true,
      }),
    ).rejects.toThrow("Broker not running");
    expect(channel.terminal()).toMatchObject({
      state: "no-browser",
      reason: "run_failed",
      terminal: true,
    });
    expect(installInitiate).not.toHaveBeenCalled();
    await expect(fs.access(AGENTS.codex.config_path())).rejects.toThrow();
  } finally {
    channel.restore();
  }
});

describe("connect --target=<agent> writes a valid config", () => {
  for (const target of TARGETS) {
    it(`works for --target=${target}`, async () => {
      await connect({
        command: "connect",
        target,
        apiBase: "https://test.invalid",
        // Skip the bot's Chrome — `open()` the URL in the default
        // browser instead. Irrelevant to "does install write a config
        // for this target," and keeps the test fast (no Chrome boot).
        skipBrowser: true,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });

      expect(installBrokerService).toHaveBeenCalledWith(process.env.TRUSTY_SQUIRE_PROFILE_DIR);
      expect(vi.mocked(installBrokerService).mock.invocationCallOrder.at(-1)).toBeLessThan(
        vi.mocked(installInitiate).mock.invocationCallOrder.at(-1)!,
      );
      const configPath = AGENTS[target].config_path();
      const exists = await fs
        .access(configPath)
        .then(() => true)
        .catch(() => false);
      expect(exists, `${target}: config file should exist at ${configPath}`).toBe(true);

      expectSquireConfig(await readSquireConfig(target), target, true);
    });
  }

  // The stranding bug: the account was claimed, but the foreground connect
  // that owned the ceremony had stopped polling, so nothing ever collected the
  // token. The broker daemon now holds the ceremony; connect only hands it off
  // and returns, and the claim lands without connect.
  it("hands the sign-in to the broker, whose claim writes the session and config", async () => {
    await connect({
      command: "connect",
      target: "hermes",
      apiBase: "https://test.invalid",
      skipBrowser: false,
      forceRelogin: false,
      noRegistry: false,
      noInteractive: true,
    });

    const start = lastCeremonyStart();
    expect(start).toMatchObject({
      confirmUrl: "https://test.invalid/install?token=test_setup_code",
      setupCode: "test_setup_code",
      apiBase: "https://test.invalid",
      finalize: {
        applyServerPrefs: true,
        baseSession: { machine_token: "tsm_test_machine_token" },
        agentConfigs: [
          {
            target: "hermes",
            configPath: AGENTS.hermes.config_path(),
            skillPath: AGENTS.hermes.skill_path(),
            agentIdentity: "hermes",
            profileDir: process.env.TRUSTY_SQUIRE_PROFILE_DIR,
          },
        ],
      },
    });
    expectSquireConfig(await readSquireConfig("hermes"), "hermes", true);
    const session = await (await openSessionStorage()).read();
    expect(session?.account_id).toBe("acct_test");
    expect(session?.agent_session_token).toBe("ts_agent_test_token");
  });

  it("carries OPENCODE_CONFIG configPath and skillPath across broker handoff after caller env is cleared", async () => {
    const customDir = path.join(tmpHome, "custom-opencode");
    const customConfig = path.join(customDir, "opencode.json");
    const customSkill = path.join(customDir, "skills", "trusty-squire", "SKILL.md");
    process.env.OPENCODE_CONFIG = customConfig;

    vi.mocked(requestBrokerCeremony).mockImplementation(async (profileDir, request) => {
      // Simulate broker daemon running without the CLI caller's OPENCODE_CONFIG override.
      if (request.action === "start") {
        delete process.env.OPENCODE_CONFIG;
      }
      return await emulateBrokerCeremony(profileDir, request);
    });

    await connect({
      command: "connect",
      target: "opencode",
      apiBase: "https://test.invalid",
      skipBrowser: false,
      forceRelogin: false,
      noRegistry: false,
      noInteractive: true,
    });

    const start = lastCeremonyStart();
    expect(start.finalize.agentConfigs).toEqual([
      expect.objectContaining({
        target: "opencode",
        configPath: customConfig,
        skillPath: customSkill,
      }),
    ]);

    const config = JSON.parse(await fs.readFile(customConfig, "utf8")) as {
      mcp: { squire: { environment: Record<string, string> } };
    };
    expect(config.mcp.squire.environment.TRUSTY_SQUIRE_ACCOUNT_ID).toBe("acct_test");
    expect(await fs.readFile(customSkill, "utf8")).toBe(
      await fs.readFile(bundledSkillPath(), "utf8"),
    );

    // Default XDG OpenCode paths must remain untouched after OPENCODE_CONFIG was cleared.
    await expect(fs.readFile(AGENTS.opencode.config_path(), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(fs.readFile(AGENTS.opencode.skill_path(), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("defers onboarding preferences to the web wizard without terminal prompts", async () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    vi.mocked(confirm).mockClear();
    vi.mocked(installPoll).mockResolvedValueOnce({
      status: "claimed",
      agent_session_token: "ts_agent_test_token",
      account_id: "acct_test",
      install_preferences: { consent_operator_inbox_otp: false },
    });

    try {
      await connect({
        command: "connect",
        target: "hermes",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });
      expect(confirm).not.toHaveBeenCalled();
      expect(lastCeremonyStart().finalize.applyServerPrefs).toBe(true);
      expect((await (await openSessionStorage()).read())?.consent_operator_inbox_otp).toBe(false);
    } finally {
      if (tty === undefined) Reflect.deleteProperty(process.stdin, "isTTY");
      else Object.defineProperty(process.stdin, "isTTY", tty);
    }
  });

  it("auto-configures all detected harnesses when --target is omitted", async () => {
    const spies = Object.values(AGENTS).map((agent) =>
      vi
        .spyOn(agent, "detect")
        .mockResolvedValue(agent.target === "claude-code" || agent.target === "cursor"),
    );
    try {
      await connect({
        command: "connect",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });

      const configuredTargets = lastCeremonyStart().finalize.agentConfigs.map((c) => c.target).sort();
      expect(configuredTargets).toEqual(["claude-code", "cursor"]);
      expectSquireConfig(await readSquireConfig("claude-code"), "claude-code", true);
      expectSquireConfig(await readSquireConfig("cursor"), "cursor", true);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("succeeds with zero detected harnesses for autonomous agent installs", async () => {
    const spies = Object.values(AGENTS).map((agent) =>
      vi.spyOn(agent, "detect").mockResolvedValue(false),
    );
    try {
      await connect({
        command: "connect",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });

      expect(lastCeremonyStart().finalize.agentConfigs).toEqual([]);
      const session = await (await openSessionStorage()).read();
      expect(session?.account_id).toBe("acct_test");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  // An agent's tool call can end the moment connect prints the window. The
  // machine channel says so: the sign-in is outstanding and this run is over.
  it("ends with a terminal needs-sign-in that carries the live window", async () => {
    vi.mocked(probeProviderSessionsAfterCeremony).mockClear();
    const channel = captureMachineChannel();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await connect({
        command: "connect",
        target: "hermes",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: true,
        json: true,
      });
      expect(probeProviderSessionsAfterCeremony).not.toHaveBeenCalled();
      const lines = channel.reports<{ terminal: boolean; state: string }>();
      expect(lines.filter((line) => line.terminal)).toHaveLength(1);
      expect(channel.terminal()).toMatchObject({
        state: "needs-sign-in",
        terminal: true,
        sign_in_url: "https://test.invalid/install?token=test_setup_code",
        browser_location: { kind: "virtual", url: TUNNEL_URL },
      });
      // The person gets the window from connect's own output.
      expect(error.mock.calls.flat().join("\n")).toContain(TUNNEL_URL);
    } finally {
      error.mockRestore();
      channel.restore();
    }
  });

  // The incident had two connects 47s apart, each with its own token and tab on
  // the same display. A connect while a ceremony is live joins it instead.
  it.each([false, true])(
    "respects broker admission before preflight (forceRelogin=%s)",
    async (forceRelogin) => {
      const storage = await openSessionStorage();
      await storage.write({
        api_base_url: "https://test.invalid",
        saved_at: "t",
        account_id: "acct_test",
        agent_session_token: "agent-token",
      });
      vi.mocked(detectProviderSessionsFromProfile).mockClear();
      vi.mocked(requestBrokerCeremony).mockImplementation(async (_profileDir, request) => {
        if (request.action === "join") {
          return {
            state: "live",
            confirm_url: "https://test.invalid/install?token=first_code",
            browser_location: { kind: "virtual", url: TUNNEL_URL },
            reused: false,
          };
        }
        throw new Error("a second connect must not start a ceremony");
      });
      vi.mocked(installInitiate).mockClear();
      vi.mocked(issueMachineToken).mockClear();
      // connect only asks a broker that is listening.
      const socket = path.join(tmpHome, "broker.sock");
      const listener = createServer();
      await new Promise<void>((resolve) => listener.listen(socket, resolve));
      vi.stubEnv("TRUSTY_SQUIRE_BROKER_SOCKET", socket);
      const channel = captureMachineChannel();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
        throw new Error(`exit:${code}`);
      });
      try {
        const result = connect({
          command: "connect",
          target: "hermes",
          apiBase: "https://test.invalid",
          skipBrowser: false,
          forceRelogin,
          noRegistry: false,
          noInteractive: true,
          json: true,
        });
        if (forceRelogin) await expect(result).rejects.toThrow("exit:1");
        else await result;
        expect(requestBrokerCeremony).toHaveBeenCalledWith(expect.any(String), {
          action: "join",
          agentConfigs: forceRelogin
            ? []
            : [
                expect.objectContaining({
                  target: "hermes",
                  configPath: AGENTS.hermes.config_path(),
                }),
              ],
        });
        expect(detectProviderSessionsFromProfile).not.toHaveBeenCalled();
        expect(installInitiate).not.toHaveBeenCalled();
        expect(issueMachineToken).not.toHaveBeenCalled();
        expect(clearProviderCookies).not.toHaveBeenCalled();
        if (forceRelogin) {
          expect(error.mock.calls.flat().join("\n")).not.toContain(TUNNEL_URL);
          return;
        }
        expect(error.mock.calls.flat().join("\n")).toContain(TUNNEL_URL);
        expect(channel.terminal()).toMatchObject({
          state: "needs-sign-in",
          terminal: true,
          sign_in_url: "https://test.invalid/install?token=first_code",
          browser_location: { kind: "virtual", url: TUNNEL_URL },
        });
      } finally {
        exit.mockRestore();
        error.mockRestore();
        channel.restore();
        vi.unstubAllEnvs();
        await new Promise<void>((resolve) => listener.close(() => resolve()));
      }
    },
  );

  // The noVNC helpers now run in the broker daemon, whose environment is not
  // the person's. Their own tunnel travels with the request.
  it("sends the caller's named login tunnel with the ceremony start", async () => {
    vi.stubEnv("TS_LOGIN_PUBLIC_HOSTNAME", "login.example.test");
    vi.stubEnv("TS_LOGIN_LOCAL_PORT", "6080");
    try {
      await connect({
        command: "connect",
        target: "hermes",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: true,
      });
      expect(lastCeremonyStart().namedTunnel).toEqual({
        hostname: "login.example.test",
        port: 6080,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // A broker from before this change cannot be running a daemon-owned
  // ceremony; its refusal of the read must not fail an ordinary connect.
  it("treats an outdated broker's ceremony read as no live ceremony", async () => {
    vi.mocked(requestBrokerCeremony).mockImplementation(async (profileDir, request) => {
      if (request.action === "join") throw new BrokerRefusal("broker_outdated", "old broker");
      return await emulateBrokerCeremony(profileDir, request);
    });
    await connect({
      command: "connect",
      target: "hermes",
      apiBase: "https://test.invalid",
      skipBrowser: false,
      forceRelogin: false,
      noRegistry: false,
      noInteractive: true,
    });
    expect(lastCeremonyStart().setupCode).toBe("test_setup_code");
  });

  it("hands --skip-browser off to the broker without opening a browser or blocking while claim is pending", async () => {
    const openMod = await import("open");
    vi.mocked(openMod.default).mockClear();
    vi.mocked(installPoll).mockResolvedValueOnce({ status: "pending" });
    const channel = captureMachineChannel();
    try {
      await connect({
        command: "connect",
        target: "hermes",
        apiBase: "https://test.invalid",
        skipBrowser: true,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: true,
        json: true,
      });
      expect(openMod.default).not.toHaveBeenCalled();
      expect(lastCeremonyStart().skipBrowser).toBe(true);
      expect(channel.terminal()).toMatchObject({
        terminal: true,
        state: "needs-sign-in",
        sign_in_url: "https://test.invalid/install?token=test_setup_code",
        browser_location: { kind: "none" },
      });
    } finally {
      channel.restore();
    }
  });

  it("--no-registry omits TRUSTY_SQUIRE_REGISTRY_URL from the config", async () => {
    await connect({
      command: "connect",
      target: TARGETS[0]!,
      apiBase: "https://test.invalid",
      skipBrowser: true,
      forceRelogin: false,
      noRegistry: true,
      noInteractive: false,
    });
    expectSquireConfig(await readSquireConfig(TARGETS[0]!), TARGETS[0]!, false);
  });

  it("keeps registry and skillification consent off when registry is disabled", async () => {
    await connect({
      command: "connect",
      target: TARGETS[0]!,
      apiBase: "https://test.invalid",
      skipBrowser: true,
      forceRelogin: false,
      noRegistry: true,
      noInteractive: false,
    });
    expectSquireConfig(await readSquireConfig(TARGETS[0]!), TARGETS[0]!, false);
    const sessionPath = path.join(process.env.XDG_CONFIG_HOME!, "trusty-squire", "session.json");
    const session = JSON.parse(await fs.readFile(sessionPath, "utf8")) as {
      consent_skillify_telemetry?: boolean;
      consent_operator_inbox_otp?: boolean;
    };
    expect(session.consent_skillify_telemetry).toBe(false);
    expect(session.consent_operator_inbox_otp).toBe(true);
  });

  it("writes the managed registry URL and skillification consent when registry is enabled", async () => {
    const prev = process.env.TRUSTY_SQUIRE_REGISTRY_URL;
    process.env.TRUSTY_SQUIRE_REGISTRY_URL = "https://staging.registry.test";
    try {
      await connect({
        command: "connect",
        target: TARGETS[0]!,
        apiBase: "https://test.invalid",
        skipBrowser: true,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });
      expectSquireConfig(await readSquireConfig(TARGETS[0]!), TARGETS[0]!, true);
      const sessionPath = path.join(process.env.XDG_CONFIG_HOME!, "trusty-squire", "session.json");
      const session = JSON.parse(await fs.readFile(sessionPath, "utf8")) as {
        consent_skillify_telemetry?: boolean;
        consent_operator_inbox_otp?: boolean;
      };
      expect(session.consent_skillify_telemetry).toBe(true);
      expect(session.consent_operator_inbox_otp).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.TRUSTY_SQUIRE_REGISTRY_URL;
      else process.env.TRUSTY_SQUIRE_REGISTRY_URL = prev;
    }
  });

  it("uses the claimed account after another connect moves the pointer", async () => {
    vi.mocked(requestBrokerCeremony).mockImplementationOnce(async (profileDir, request) => {
      const view = await emulateBrokerCeremony(profileDir, request);
      const storage = await openSessionStorage();
      await storage.write({
        api_base_url: "https://other-account.invalid",
        saved_at: new Date().toISOString(),
        machine_token: "other-machine-token",
        agent_session_token: "other-agent-token",
        account_id: "acct_other",
      });
      return view;
    });

    await connect({
      command: "connect",
      target: "claude-code",
      apiBase: "https://test.invalid",
      skipBrowser: true,
      forceRelogin: false,
      noRegistry: false,
      noInteractive: false,
    });

    expectSquireConfig(await readSquireConfig("claude-code"), "claude-code", true);
    expect((await (await openSessionStorage()).read())?.account_id).toBe("acct_other");
  });

  it("reconnects Hermes in its recorded profile from lock through browser", async () => {
    vi.mocked(probeProviderSessionsAfterCeremony).mockClear();
    const hermesProfile = path.join(tmpHome, "profiles", "hermes");
    const codexProfile = path.join(tmpHome, "profiles", "codex");
    await AGENTS.hermes.writeConfig({
      command: "node",
      args: ["old-hermes", "server"],
      env: {
        TRUSTY_SQUIRE_AGENT_IDENTITY: "hermes",
        TRUSTY_SQUIRE_ACCOUNT_ID: "acct_test",
        TRUSTY_SQUIRE_PROFILE_DIR: hermesProfile,
        HERMES_UNRELATED_ENV: "keep-me",
        SECRET_FIXTURE_ENV: "must-not-be-logged",
      },
    });
    await AGENTS.codex.writeConfig({
      command: "node",
      args: ["old-codex", "server"],
      env: {
        TRUSTY_SQUIRE_AGENT_IDENTITY: "codex",
        TRUSTY_SQUIRE_ACCOUNT_ID: "acct_codex",
        TRUSTY_SQUIRE_PROFILE_DIR: codexProfile,
      },
    });
    const previous = {
      profile: process.env.TRUSTY_SQUIRE_PROFILE_DIR,
      account: process.env.TRUSTY_SQUIRE_ACCOUNT_ID,
      identity: process.env.TRUSTY_SQUIRE_AGENT_IDENTITY,
    };
    delete process.env.TRUSTY_SQUIRE_PROFILE_DIR;
    delete process.env.TRUSTY_SQUIRE_ACCOUNT_ID;
    delete process.env.TRUSTY_SQUIRE_AGENT_IDENTITY;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await connect({
        command: "connect",
        target: "hermes",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: true,
        forceReloginProvider: "google",
        noRegistry: false,
        noInteractive: true,
      });

      expect(clearProviderCookies).toHaveBeenCalledWith(hermesProfile, "google");
      expect(clearBrowserProfile).not.toHaveBeenCalled();
      expect(requestBrokerCeremony).toHaveBeenCalledWith(
        hermesProfile,
        expect.objectContaining({
          action: "start",
          finalize: expect.objectContaining({
            agentConfigs: [
              {
                target: "hermes",
                configPath: AGENTS.hermes.config_path(),
                skillPath: AGENTS.hermes.skill_path(),
                agentIdentity: "hermes",
                profileDir: hermesProfile,
              },
            ],
          }),
        }),
      );
      expect(probeProviderSessionsAfterCeremony).not.toHaveBeenCalled();
      // The profile operation guard now belongs to the ceremony launcher
      // itself (launchCeremonyBrowserContext / the broker's own custody),
      // not to the connect flow around it — the ceremony this suite mocks
      // therefore runs without one. google-login.test.ts pins the guard
      // contract on the real launcher.
      const config = await readSquireConfig("hermes");
      expect(config.env).toMatchObject({
        TRUSTY_SQUIRE_AGENT_IDENTITY: "hermes",
        TRUSTY_SQUIRE_ACCOUNT_ID: "acct_test",
        TRUSTY_SQUIRE_PROFILE_DIR: hermesProfile,
        HERMES_UNRELATED_ENV: "keep-me",
        SECRET_FIXTURE_ENV: "must-not-be-logged",
      });
      expect(`${warn.mock.calls.flat()} ${error.mock.calls.flat()}`).not.toContain(
        "must-not-be-logged",
      );
    } finally {
      warn.mockRestore();
      error.mockRestore();
      if (previous.profile === undefined) delete process.env.TRUSTY_SQUIRE_PROFILE_DIR;
      else process.env.TRUSTY_SQUIRE_PROFILE_DIR = previous.profile;
      if (previous.account === undefined) delete process.env.TRUSTY_SQUIRE_ACCOUNT_ID;
      else process.env.TRUSTY_SQUIRE_ACCOUNT_ID = previous.account;
      if (previous.identity === undefined) delete process.env.TRUSTY_SQUIRE_AGENT_IDENTITY;
      else process.env.TRUSTY_SQUIRE_AGENT_IDENTITY = previous.identity;
    }
  });

  it("keeps bare force-relogin as an intentional account-switch path", async () => {
    const hermesProfile = path.join(tmpHome, "profiles", "hermes-switch");
    await fs.mkdir(hermesProfile, { recursive: true });
    const anchor = profileDeviceAnchor(hermesProfile);
    if (anchor === null) throw new Error("profile has no device anchor");
    await writeBrokerUnitMarker(hermesProfile, {
      version: 1,
      socket: path.join(tmpHome, "broker.sock"),
      profile: anchor,
      accountBinding: "acct_old",
    });
    await fs.writeFile(
      brokerAccountBindingPath(hermesProfile),
      JSON.stringify({ version: 1, accountId: "acct_old" }),
    );
    await AGENTS.hermes.writeConfig({
      command: "node",
      args: ["old", "server"],
      env: {
        TRUSTY_SQUIRE_AGENT_IDENTITY: "hermes",
        TRUSTY_SQUIRE_ACCOUNT_ID: "acct_old",
        TRUSTY_SQUIRE_PROFILE_DIR: hermesProfile,
      },
    });
    vi.mocked(installPoll).mockResolvedValueOnce({
      status: "claimed",
      agent_session_token: "ts_agent_new",
      account_id: "acct_new",
    });
    const previousProfile = process.env.TRUSTY_SQUIRE_PROFILE_DIR;
    const previousAccount = process.env.TRUSTY_SQUIRE_ACCOUNT_ID;
    delete process.env.TRUSTY_SQUIRE_PROFILE_DIR;
    delete process.env.TRUSTY_SQUIRE_ACCOUNT_ID;
    try {
      // A live broker holds the profile, so the old binding survives the
      // deferred logout and must be replaced after the claimed sign-in.
      vi.mocked(clearProviderCookies).mockRejectedValueOnce(new ProfileBusyError("profile busy"));
      await connect({
        command: "connect",
        target: "hermes",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: true,
        noRegistry: false,
        noInteractive: true,
      });
      // The busy profile's cookie clear rides the ceremony tab instead.
      expect(lastCeremonyStart().forceRelogin).toBe("all");
      expect(clearBrowserProfile).not.toHaveBeenCalledWith(hermesProfile);
      expect(await readBrokerAccountBinding(hermesProfile)).toBe("acct_new");
      const marker = readBrokerUnitMarkerSync(hermesProfile);
      expect(marker.kind).toBe("valid");
      if (marker.kind === "valid") expect(marker.marker.accountBinding).toBe("acct_new");
      await expect(
        brokerConnectionTarget(hermesProfile, path.join(tmpHome, "broker.sock"), {
          accountId: "acct_new",
        }),
      ).resolves.toEqual({ socket: path.join(tmpHome, "broker.sock") });
      await expect(
        brokerConnectionTarget(hermesProfile, path.join(tmpHome, "broker.sock"), {
          accountId: "acct_old",
        }),
      ).rejects.toThrow(/bound to account/);
      expectSquireConfig(
        await readSquireConfig("hermes"),
        "hermes",
        true,
        "acct_new",
        hermesProfile,
      );
    } finally {
      if (previousProfile === undefined) delete process.env.TRUSTY_SQUIRE_PROFILE_DIR;
      else process.env.TRUSTY_SQUIRE_PROFILE_DIR = previousProfile;
      if (previousAccount === undefined) delete process.env.TRUSTY_SQUIRE_ACCOUNT_ID;
      else process.env.TRUSTY_SQUIRE_ACCOUNT_ID = previousAccount;
    }
  });

  // The ceremony waits the pairing token's LIFETIME, counted from when the
  // initiate response arrived. Differencing the server's `expires_at` against
  // this machine's clock made the window a function of clock skew: a host
  // running ten minutes fast collapsed a 2FA sign-in to sixty seconds.
  it("waits the token's lifetime even when this machine's clock is skewed", async () => {
    vi.mocked(installInitiate).mockResolvedValueOnce({
      setup_code: "test_setup_code",
      confirm_url: "https://test.invalid/install?token=test_setup_code",
      // As a host running ten minutes ahead of the server sees it.
      expires_at: new Date(Date.now() - 600_000).toISOString(),
    });
    const before = Date.now();

    await connect({
      command: "connect",
      target: "hermes",
      apiBase: "https://test.invalid",
      skipBrowser: false,
      forceRelogin: false,
      noRegistry: false,
      noInteractive: true,
    });

    const { ttlMs } = lastCeremonyStart();
    expect(ttlMs).toBeGreaterThan(9 * 60_000);
    expect(ttlMs).toBeLessThanOrEqual(10 * 60_000 - (Date.now() - before) + 1_000);
  });

  // Intent item 4: "whether the profile/browser is currently held by another
  // session ... as a code". A ceremony the profile gate refuses is exactly
  // that. Flattening the refusal to a string made it `needs-sign-in` with a
  // live URL, and a caller that opened it elsewhere claimed the install with
  // no provider session in the bot's Chrome — which the run's own gate rejects.
  it("reports a ceremony the profile gate refused as busy, not as a sign-in", async () => {
    refuseCeremonyStart(
      new ProfileBusyError("another Trusty Squire session is already using the browser"),
    );
    const machine = captureMachineChannel();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit:${code}`);
    });
    try {
      await expect(
        connect({
          command: "connect",
          target: "hermes",
          apiBase: "https://test.invalid",
          skipBrowser: false,
          forceRelogin: false,
          noRegistry: false,
          noInteractive: true,
          json: true,
        }),
      ).rejects.toThrow("exit:1");
      const report = machine.terminal<{
        state: string;
        sign_in_url: string | null;
        holder: { kind: string };
      }>();
      expect(report.state).toBe("busy");
      expect(report.sign_in_url).toBeNull();
      expect(report.holder).toBeDefined();
    } finally {
      exit.mockRestore();
      error.mockRestore();
      machine.restore();
    }
  });

  // A resident broker that refuses the ceremony holds the browser just as
  // surely as the profile gate does. Flattening its refusal to a string put
  // `needs-sign-in` and a live URL on the machine channel, and a caller that
  // opened that URL elsewhere claimed the install with no provider session in
  // the bot's Chrome — which this run's own gate then rejects.
  it("reports a resident broker's refusal as busy, not as a sign-in", async () => {
    refuseCeremonyStart(
      new BrokerRefusal("broker_unavailable", "a stale-credential broker is still serving clients"),
    );
    const machine = captureMachineChannel();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit:${code}`);
    });
    try {
      await expect(
        connect({
          command: "connect",
          target: "hermes",
          apiBase: "https://test.invalid",
          skipBrowser: false,
          forceRelogin: false,
          noRegistry: false,
          noInteractive: true,
          json: true,
        }),
      ).rejects.toThrow("exit:1");
      const report = machine.terminal<{
        state: string;
        reason: string | null;
        sign_in_url: string | null;
      }>();
      expect(report.state).toBe("busy");
      expect(report.reason).toBeNull();
      expect(report.sign_in_url).toBeNull();
    } finally {
      exit.mockRestore();
      error.mockRestore();
      machine.restore();
    }
  });

  // Not every BrokerRefusal is contention: the wire mints `broker_lost` when
  // the daemon dies mid-ceremony and `launch_timeout` when its Chrome never
  // came up. Reporting those as `busy` told a caller to wait for a holder that
  // does not exist, on a run that actually broke.
  it("reports a broker that died mid-ceremony as a failed run, not as busy", async () => {
    refuseCeremonyStart(new BrokerRefusal("broker_lost", "Broker connection is closed"));
    const machine = captureMachineChannel();
    const human: string[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation((message?: unknown) => {
      human.push(String(message));
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit:${code}`);
    });
    try {
      await expect(
        connect({
          command: "connect",
          target: "hermes",
          apiBase: "https://test.invalid",
          skipBrowser: false,
          forceRelogin: false,
          noRegistry: false,
          noInteractive: true,
          json: true,
        }),
      ).rejects.toThrow("exit:1");
      const report = machine.terminal<{ state: string; reason: string | null }>();
      expect(report.state).toBe("no-browser");
      expect(report.reason).toBe("run_failed");
      // The human copy is unchanged: the refusal's own message names the
      // recovery, and it has always been printed this way.
      expect(human.join("\n")).toContain("Broker connection is closed");
    } finally {
      exit.mockRestore();
      warn.mockRestore();
      error.mockRestore();
      machine.restore();
    }
  });

  // Connect blocks for minutes waiting on a human. A channel that only speaks
  // at settle is silent for exactly the window in which the link is live, which
  // left a caller scraping the boxen frame on stderr for it.
  it("puts the sign-in URL on the machine channel before it starts waiting", async () => {
    const machine = captureMachineChannel();
    try {
      await connect({
        command: "connect",
        target: "hermes",
        apiBase: "https://test.invalid",
        skipBrowser: true,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: true,
        json: true,
      });
      const lines = machine.reports<{
        terminal: boolean;
        state: string;
        sign_in_url: string | null;
      }>();
      expect(lines[0]).toMatchObject({ state: "connecting", terminal: false });
      const signIn = lines.find((line) => line.state === "needs-sign-in");
      expect(signIn?.terminal).toBe(false);
      expect(signIn?.sign_in_url).toBe("https://test.invalid/install?token=test_setup_code");
      // Exactly one line ends the run, and it is the last one.
      expect(lines.filter((line) => line.terminal)).toHaveLength(1);
      expect(lines.at(-1)?.terminal).toBe(true);
    } finally {
      machine.restore();
    }
  });

  // Item 5 names three answers: a real display, a virtual one, or nowhere
  // reachable. A ceremony whose rig never came up showed the page nowhere —
  // handing back a live URL plus an English sentence to interpret is the
  // parsing this surface exists to delete.
  it("reports a ceremony that showed the page nowhere as unreachable", async () => {
    vi.mocked(requestBrokerCeremony).mockImplementation(async (profileDir, request) =>
      request.action === "start"
        ? {
            state: "unshowable",
            confirm_url: request.confirmUrl,
            reason: "x11vnc is not installed",
          }
        : await emulateBrokerCeremony(profileDir, request),
    );
    const machine = captureMachineChannel();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit:${code}`);
    });
    try {
      await expect(
        connect({
          command: "connect",
          target: "hermes",
          apiBase: "https://test.invalid",
          skipBrowser: false,
          forceRelogin: false,
          noRegistry: false,
          noInteractive: true,
          json: true,
        }),
      ).rejects.toThrow("exit:1");
      const report = machine.terminal<{
        state: string;
        sign_in_url: string | null;
        browser_location: { kind: string; reason?: string };
      }>();
      expect(report.browser_location.kind).toBe("unreachable");
      expect(report.browser_location.reason).toBe("x11vnc is not installed");
      expect(report.state).toBe("no-browser");
      expect(report.sign_in_url).toBe("https://test.invalid/install?token=test_setup_code");
    } finally {
      exit.mockRestore();
      warn.mockRestore();
      error.mockRestore();
      machine.restore();
    }
  });

  // Item 5 is answered where the browser was placed. A virtual display carries
  // the address that reaches it, on the line that ends the run, while the
  // daemon keeps the tunnel up.
  it("reports the virtual display and its live address when it hands off", async () => {
    vi.mocked(installPoll).mockResolvedValue({ status: "pending" });
    const machine = captureMachineChannel();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await connect({
        command: "connect",
        target: "hermes",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: true,
        json: true,
      });
      const lines = machine.reports<{
        terminal: boolean;
        state: string;
        sign_in_url: string | null;
        browser_location: { kind: string; url?: string };
      }>();
      expect(lines[0]).toMatchObject({ state: "connecting", terminal: false });
      const settled = lines.at(-1);
      expect(settled?.terminal).toBe(true);
      expect(settled?.state).toBe("needs-sign-in");
      expect(settled?.sign_in_url).toBe("https://test.invalid/install?token=test_setup_code");
      expect(settled?.browser_location).toEqual({ kind: "virtual", url: TUNNEL_URL });
      // Nothing was claimed, so nothing was written yet.
      expect(await (await openSessionStorage()).read()).toBeNull();
    } finally {
      error.mockRestore();
      machine.restore();
      vi.mocked(installPoll).mockReset();
      vi.mocked(installPoll).mockResolvedValue({
        status: "claimed",
        agent_session_token: "ts_agent_test_token",
        account_id: "acct_test",
      });
    }
  });

  it("reports browser_location none and never calls open() on --skip-browser handoff", async () => {
    const openMod = await import("open");
    vi.mocked(openMod.default).mockClear();
    const machine = captureMachineChannel();
    try {
      await connect({
        command: "connect",
        target: "hermes",
        apiBase: "https://test.invalid",
        skipBrowser: true,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: true,
        json: true,
      });
      const report = machine.terminal<{
        state: string;
        terminal: boolean;
        browser_location: { kind: string };
      }>();
      expect(openMod.default).not.toHaveBeenCalled();
      expect(report.terminal).toBe(true);
      expect(report.state).toBe("needs-sign-in");
      expect(report.browser_location.kind).toBe("none");
    } finally {
      machine.restore();
    }
  });

  it.each([false, true])("refreshes detected harnesses quietly (warnings: %s)", async (withWarnings) => {
    const targets = ["claude-code", "cursor", "codex", "goose", "hermes", "opencode"] as const;
    const settingsPath = path.join(tmpHome, ".claude", "settings.json");
    const bundledSkill = await fs.readFile(bundledSkillPath(), "utf8");
    for (const target of targets) {
      const skillPath = AGENTS[target].skill_path();
      await fs.mkdir(path.dirname(skillPath), { recursive: true });
      if (withWarnings && target === "hermes") {
        await fs.mkdir(skillPath);
      } else {
        await fs.writeFile(skillPath, "outdated skill");
      }
    }
    await fs.writeFile(AGENTS.goose.config_path(), "{}\n");
    const otherProfile = path.join(tmpHome, "other-profile");
    if (withWarnings) {
      await fs.mkdir(settingsPath);
      await AGENTS.cursor.writeConfig({
        ...resolveServerLaunch(),
        env: { TRUSTY_SQUIRE_PROFILE_DIR: otherProfile },
      });
    }
    await rebindBrokerProfileAccount(process.env.TRUSTY_SQUIRE_PROFILE_DIR!, "acct_tty_hint");
    const storage = await openSessionStorage();
    await storage.write({
      api_base_url: "https://test.invalid",
      saved_at: new Date().toISOString(),
      machine_token: "tsm_existing",
      agent_session_token: "ts_existing_valid",
      account_id: "acct_tty_hint",
      consent_skillify_telemetry: false,
      consent_operator_inbox_otp: true,
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("[]", { status: 200 }),
    );
    vi.mocked(detectProviderSessionsFromProfile).mockResolvedValueOnce(["google"]);
    vi.mocked(confirmLiveGoogleProviderSnapshot).mockResolvedValueOnce(["google"]);
    vi.mocked(confirm).mockClear();
    const origIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    const stderr: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((message) => {
      stderr.push(String(message));
    });
    try {
      await connect({
        command: "connect",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process.stdout, "isTTY", { value: origIsTTY, configurable: true });
      fetchSpy.mockRestore();
      warn.mockRestore();
    }

    const refreshed = targets.filter((target) => !withWarnings || target !== "cursor");
    const names = refreshed.map((target) => AGENTS[target].display_name).join(", ");
    expect(stripVTControlCharacters(stderr.join("\n")).trim().split("\n")).toEqual([
      "Trusty Squire",
      "",
      ...(withWarnings
        ? [
            "ℹ Preserving existing Cursor binding; pass --target=cursor to reconfigure it.",
            "  Couldn't write .claude/settings.json permissions (non-fatal)",
            "  Couldn't install Trusty Squire skill for Hermes (non-fatal)",
          ]
        : []),
      `✓ Already connected (google). ${names} config refreshed.`,
      "  Provider sessions: Google connected; GitHub not connected",
      "Pass --force-relogin to switch accounts.",
    ]);
    for (const target of refreshed) {
      expectSquireConfig(await readSquireConfig(target), target, false, "acct_tty_hint");
      if (!withWarnings || target !== "hermes") {
        expect(await fs.readFile(AGENTS[target].skill_path(), "utf8")).toBe(bundledSkill);
      }
    }
    if (withWarnings) {
      expect(await AGENTS.cursor.readConfigEnv()).toEqual({
        TRUSTY_SQUIRE_PROFILE_DIR: otherProfile,
      });
      expect(await fs.readFile(AGENTS.cursor.skill_path(), "utf8")).toBe(bundledSkill);
    } else {
      const settings = JSON.parse(await fs.readFile(settingsPath, "utf8"));
      expect(settings.permissions.allow).toEqual([
        "mcp__squire__use_credential",
        "mcp__squire__list_credentials",
        "mcp__squire__store_credential",
      ]);
    }
  });

  it("preserves existing explicit account bindings when two detected harnesses belong to different accounts", async () => {
    const alphaProfile = path.join(tmpHome, "profiles", "alpha");
    const betaProfile = path.join(tmpHome, "profiles", "beta");
    await AGENTS["claude-code"].writeConfig({
      command: "npx",
      args: ["-y", "@trusty-squire/mcp@latest", "server"],
      env: {
        TRUSTY_SQUIRE_AGENT_IDENTITY: "claude-code",
        TRUSTY_SQUIRE_ACCOUNT_ID: "acct_alpha",
        TRUSTY_SQUIRE_PROFILE_DIR: alphaProfile,
      },
    });
    await AGENTS.cursor.writeConfig({
      command: "npx",
      args: ["-y", "@trusty-squire/mcp@latest", "server"],
      env: {
        TRUSTY_SQUIRE_AGENT_IDENTITY: "cursor",
        TRUSTY_SQUIRE_ACCOUNT_ID: "acct_beta",
        TRUSTY_SQUIRE_PROFILE_DIR: betaProfile,
      },
    });
    for (const target of ["claude-code", "cursor"] as const) {
      const skillPath = AGENTS[target].skill_path();
      await fs.mkdir(path.dirname(skillPath), { recursive: true });
      await fs.writeFile(skillPath, "outdated skill");
    }
    const bundledSkill = await fs.readFile(bundledSkillPath(), "utf8");
    const detectSpies = Object.values(AGENTS).map((a) =>
      vi
        .spyOn(a, "detect")
        .mockResolvedValue(a.target === "claude-code" || a.target === "cursor"),
    );
    const prevProfile = process.env.TRUSTY_SQUIRE_PROFILE_DIR;
    const prevAccount = process.env.TRUSTY_SQUIRE_ACCOUNT_ID;
    const prevIdentity = process.env.TRUSTY_SQUIRE_AGENT_IDENTITY;
    delete process.env.TRUSTY_SQUIRE_PROFILE_DIR;
    delete process.env.TRUSTY_SQUIRE_ACCOUNT_ID;
    delete process.env.TRUSTY_SQUIRE_AGENT_IDENTITY;
    try {
      await connect({
        command: "connect",
        apiBase: "https://test.invalid",
        skipBrowser: true,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });
      const claudeEnv = (await readSquireConfig("claude-code")).env as Record<string, string>;
      const cursorEnv = (await readSquireConfig("cursor")).env as Record<string, string>;
      expect(claudeEnv.TRUSTY_SQUIRE_ACCOUNT_ID).toBe("acct_alpha");
      expect(claudeEnv.TRUSTY_SQUIRE_PROFILE_DIR).toBe(alphaProfile);
      expect(cursorEnv.TRUSTY_SQUIRE_ACCOUNT_ID).toBe("acct_beta");
      expect(cursorEnv.TRUSTY_SQUIRE_PROFILE_DIR).toBe(betaProfile);
      for (const target of ["claude-code", "cursor"] as const) {
        expect(await fs.readFile(AGENTS[target].skill_path(), "utf8")).toBe(bundledSkill);
      }
    } finally {
      detectSpies.forEach((s) => s.mockRestore());
      if (prevProfile !== undefined) process.env.TRUSTY_SQUIRE_PROFILE_DIR = prevProfile;
      if (prevAccount !== undefined) process.env.TRUSTY_SQUIRE_ACCOUNT_ID = prevAccount;
      if (prevIdentity !== undefined) process.env.TRUSTY_SQUIRE_AGENT_IDENTITY = prevIdentity;
    }
  });

  it.each(["google", "github"] as const)(
    "rebinds after a scoped %s refresh claims a different account",
    async (provider) => {
      const hermesProfile = path.join(tmpHome, "profiles", `hermes-scoped-${provider}`);
      await fs.mkdir(hermesProfile, { recursive: true });
      const anchor = profileDeviceAnchor(hermesProfile);
      if (anchor === null) throw new Error("profile has no device anchor");
      await writeBrokerUnitMarker(hermesProfile, {
        version: 1,
        socket: path.join(tmpHome, "broker.sock"),
        profile: anchor,
        accountBinding: "acct_scoped_original",
      });
      await fs.writeFile(
        brokerAccountBindingPath(hermesProfile),
        JSON.stringify({ version: 1, accountId: "acct_scoped_original" }),
      );
      await AGENTS.hermes.writeConfig({
        command: "node",
        args: ["old", "server"],
        env: {
          TRUSTY_SQUIRE_AGENT_IDENTITY: "hermes",
          TRUSTY_SQUIRE_ACCOUNT_ID: "acct_scoped_original",
          TRUSTY_SQUIRE_PROFILE_DIR: hermesProfile,
        },
      });
      vi.mocked(installPoll).mockResolvedValueOnce({
        status: "claimed",
        agent_session_token: "ts_agent_new",
        account_id: "acct_scoped_new",
      });
      const previousProfile = process.env.TRUSTY_SQUIRE_PROFILE_DIR;
      const previousAccount = process.env.TRUSTY_SQUIRE_ACCOUNT_ID;
      delete process.env.TRUSTY_SQUIRE_PROFILE_DIR;
      delete process.env.TRUSTY_SQUIRE_ACCOUNT_ID;
      try {
        vi.mocked(clearProviderCookies).mockRejectedValueOnce(new ProfileBusyError("profile busy"));
        if (provider === "github") {
          vi.mocked(detectProviderSessionsFromProfile).mockResolvedValueOnce(["google", "github"]);
        }
        await connect({
          command: "connect",
          target: "hermes",
          apiBase: "https://test.invalid",
          skipBrowser: false,
          forceRelogin: true,
          forceReloginProvider: provider,
          noRegistry: false,
          noInteractive: true,
        });
        const config = await readSquireConfig("hermes");
        expect(config.env).toMatchObject({
          TRUSTY_SQUIRE_ACCOUNT_ID: "acct_scoped_new",
          TRUSTY_SQUIRE_PROFILE_DIR: hermesProfile,
        });
        expect(await readBrokerAccountBinding(hermesProfile)).toBe("acct_scoped_new");
        const marker = readBrokerUnitMarkerSync(hermesProfile);
        expect(marker.kind).toBe("valid");
        if (marker.kind === "valid") expect(marker.marker.accountBinding).toBe("acct_scoped_new");
      } finally {
        if (previousProfile === undefined) delete process.env.TRUSTY_SQUIRE_PROFILE_DIR;
        else process.env.TRUSTY_SQUIRE_PROFILE_DIR = previousProfile;
        if (previousAccount === undefined) delete process.env.TRUSTY_SQUIRE_ACCOUNT_ID;
        else process.env.TRUSTY_SQUIRE_ACCOUNT_ID = previousAccount;
      }
    },
  );

  it("keeps registry contribution off on fresh install and preserves local opt-out on re-pair", async () => {
    // 1. Fresh install: server returns registry_enabled: false when no choice exists.
    vi.mocked(installPoll).mockResolvedValueOnce({
      status: "claimed",
      agent_session_token: "ts_agent_fresh_off",
      account_id: "acct_registry_optout",
      install_preferences: {
        registry_enabled: false,
        consent_operator_inbox_otp: true,
      },
    });
    await connect({
      command: "connect",
      target: "claude-code",
      apiBase: "https://test.invalid",
      skipBrowser: false,
      forceRelogin: false,
      noRegistry: false,
      noInteractive: true,
    });
    expectSquireConfig(
      await readSquireConfig("claude-code"),
      "claude-code",
      false,
      "acct_registry_optout",
    );
    const storage = await openSessionStorage();
    expect((await storage.read("acct_registry_optout"))?.consent_skillify_telemetry).toBe(false);

    // 2. Re-pair after opting out: even when install_preferences is omitted, local opt-out stays false.
    vi.mocked(installPoll).mockResolvedValueOnce({
      status: "claimed",
      agent_session_token: "ts_agent_repair_off",
      account_id: "acct_registry_optout",
    });
    await connect({
      command: "connect",
      target: "claude-code",
      apiBase: "https://test.invalid",
      skipBrowser: false,
      forceRelogin: true,
      noRegistry: false,
      noInteractive: true,
    });
    expectSquireConfig(
      await readSquireConfig("claude-code"),
      "claude-code",
      false,
      "acct_registry_optout",
    );
    expect((await storage.read("acct_registry_optout"))?.consent_skillify_telemetry).toBe(false);
  });

  it("preserves a local opt-out saved while offline across re-pair and reconciles revision once synced", async () => {
    const storage = await openSessionStorage();

    // 1. Initial install with a server-side opt-in at revision 1 (real /status claim shape).
    vi.mocked(installPoll).mockResolvedValueOnce({
      status: "claimed",
      agent_session_token: "ts_agent_initial_optin",
      account_id: "acct_settings_optout",
      install_preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: true,
        revision: 1,
      },
    } as never);
    await connect({
      command: "connect",
      target: "claude-code",
      apiBase: "https://test.invalid",
      skipBrowser: false,
      forceRelogin: false,
      noRegistry: false,
      noInteractive: true,
    });
    expectSquireConfig(
      await readSquireConfig("claude-code"),
      "claude-code",
      true,
      "acct_settings_optout",
    );
    const initialSaved = await storage.read("acct_settings_optout");
    expect(initialSaved?.consent_skillify_telemetry).toBe(true);
    expect(initialSaved?.preferences_revision).toBe(1);
    expect(initialSaved?.pending_preferences).toBeUndefined();

    // 2. User disables recipe contribution through `settings` while offline (sync fails 503).
    //    Only opt-out fields (`false`) are ever sent over an agent bearer token.
    const syncCalls: Array<{ url: string; body: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      syncCalls.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response('{"error":"offline"}', { status: 503 });
    });
    const origStdinTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    vi.mocked(confirm)
      .mockResolvedValueOnce(false) // registryEnabled = false (opt out)
      .mockResolvedValueOnce(true) // consentOperatorInboxOtp = true
      .mockResolvedValueOnce(true); // Save these settings? = true
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await settings({
        command: "settings",
        target: "claude-code",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });
      const output = warn.mock.calls.flat().join("\n");
      expect(output).toContain("Wrote Claude Code MCP config");
      expect(output).toContain("Installed Trusty Squire skill");
      expect(output).not.toContain("Skill registry disabled");
    } finally {
      warn.mockRestore();
      Object.defineProperty(process.stdin, "isTTY", { value: origStdinTTY, configurable: true });
      fetchSpy.mockRestore();
    }
    expect(syncCalls).toEqual([
      {
        url: "https://test.invalid/v1/mcp/install/preferences",
        body: JSON.stringify({ expected_revision: 1, registry_enabled: false }),
      },
    ]);
    expectSquireConfig(
      await readSquireConfig("claude-code"),
      "claude-code",
      false,
      "acct_settings_optout",
    );
    const offlineSaved = await storage.read("acct_settings_optout");
    expect(offlineSaved?.consent_skillify_telemetry).toBe(false);
    expect(offlineSaved?.pending_preferences).toEqual({
      registry_enabled: { value: false, base_revision: 1 },
    });

    // 3. Re-pair with the REAL claim response shape where the server is still at revision 1.
    vi.mocked(installPoll).mockResolvedValueOnce({
      status: "claimed",
      agent_session_token: "ts_agent_repair_after_settings",
      account_id: "acct_settings_optout",
      install_preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: true,
        revision: 1,
      },
    } as never);
    const repairSyncCalls: Array<{ url: string; body: string }> = [];
    const repairFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      repairSyncCalls.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response(
        JSON.stringify({
          ok: true,
          revision: 2,
          preferences: {
            registry_enabled: false,
            consent_operator_inbox_otp: true,
            revision: 2,
          },
        }),
        { status: 200 },
      );
    });
    try {
      await connect({
        command: "connect",
        target: "claude-code",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: true,
        noRegistry: false,
        noInteractive: true,
      });
    } finally {
      repairFetchSpy.mockRestore();
    }

    // Pending offline opt-out survives re-pair, syncs to server rev 2, and clears pending_preferences.
    expectSquireConfig(
      await readSquireConfig("claude-code"),
      "claude-code",
      false,
      "acct_settings_optout",
    );
    const reconciled = await storage.read("acct_settings_optout");
    expect(reconciled?.consent_skillify_telemetry).toBe(false);
    expect(reconciled?.preferences_revision).toBe(2);
    expect(reconciled?.pending_preferences).toBeUndefined();
    expect(repairSyncCalls).toEqual([
      {
        url: "https://test.invalid/v1/mcp/install/preferences",
        body: JSON.stringify({ expected_revision: 1, registry_enabled: false }),
      },
    ]);
  });

  it("lets a newer opt-out made on another machine override both a stale cached opt-in and a stale pending local edit", async () => {
    const storage = await openSessionStorage();

    // 1. Machine A installs and caches server-side opt-in at revision 1 (no pending local edit).
    vi.mocked(installPoll).mockResolvedValueOnce({
      status: "claimed",
      agent_session_token: "ts_agent_machine_a_v1",
      account_id: "acct_multi_machine",
      install_preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: true,
        revision: 1,
      },
    } as never);
    await connect({
      command: "connect",
      target: "claude-code",
      apiBase: "https://test.invalid",
      skipBrowser: false,
      forceRelogin: false,
      noRegistry: false,
      noInteractive: true,
    });
    expectSquireConfig(
      await readSquireConfig("claude-code"),
      "claude-code",
      true,
      "acct_multi_machine",
    );

    // 2. Meanwhile Machine B opts out on the server (revision advances to 2, registry_enabled: false).
    //    Machine A re-pairs and receives revision 2 from the server.
    vi.mocked(installPoll).mockResolvedValueOnce({
      status: "claimed",
      agent_session_token: "ts_agent_machine_a_v2",
      account_id: "acct_multi_machine",
      install_preferences: {
        registry_enabled: false,
        consent_operator_inbox_otp: true,
        revision: 2,
      },
    } as never);
    const syncSpy = vi.spyOn(globalThis, "fetch");
    try {
      await connect({
        command: "connect",
        target: "claude-code",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: true,
        noRegistry: false,
        noInteractive: true,
      });
    } finally {
      expect(syncSpy).not.toHaveBeenCalled();
      syncSpy.mockRestore();
    }
    expectSquireConfig(
      await readSquireConfig("claude-code"),
      "claude-code",
      false,
      "acct_multi_machine",
    );
    const afterRemoteOptOut = await storage.read("acct_multi_machine");
    expect(afterRemoteOptOut?.consent_skillify_telemetry).toBe(false);
    expect(afterRemoteOptOut?.preferences_revision).toBe(2);
    expect(afterRemoteOptOut?.pending_preferences).toBeUndefined();

    // 3. Even if Machine A had an older unsynced pending edit based on rev 2 (e.g. local opt-in),
    //    a newer server opt-out at rev 3 from another machine still wins and clears pending_preferences.
    await storage.write({
      ...afterRemoteOptOut!,
      consent_skillify_telemetry: true,
      preferences_revision: 2,
      pending_preferences: { registry_enabled: { value: true, base_revision: 2 } },
    });
    vi.mocked(installPoll).mockResolvedValueOnce({
      status: "claimed",
      agent_session_token: "ts_agent_machine_a_v3",
      account_id: "acct_multi_machine",
      install_preferences: {
        registry_enabled: false,
        consent_operator_inbox_otp: true,
        revision: 3,
      },
    } as never);
    const syncSpy2 = vi.spyOn(globalThis, "fetch");
    try {
      await connect({
        command: "connect",
        target: "claude-code",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: true,
        noRegistry: false,
        noInteractive: true,
      });
    } finally {
      expect(syncSpy2).not.toHaveBeenCalled();
      syncSpy2.mockRestore();
    }
    expectSquireConfig(
      await readSquireConfig("claude-code"),
      "claude-code",
      false,
      "acct_multi_machine",
    );
    const afterNewerRemoteOptOut = await storage.read("acct_multi_machine");
    expect(afterNewerRemoteOptOut?.consent_skillify_telemetry).toBe(false);
    expect(afterNewerRemoteOptOut?.preferences_revision).toBe(3);
    expect(afterNewerRemoteOptOut?.pending_preferences).toBeUndefined();
  });

  it("reconciles 409 revision conflicts on concurrent changes to both preferences and never promotes an unchecked pending edit", async () => {
    const storage = await openSessionStorage();

    // Part A: Machine A has pending offline opt-out of registry at base_revision 1,
    // and an unrelated pending enable of inbox OTP at base_revision 1.
    // On re-pair, /status sees revision 1, so Machine A sends expected_revision: 1
    // for registry_enabled: false. Meanwhile the owner updated BOTH preferences on
    // the server (rev 2: registry_enabled: true, consent_operator_inbox_otp: false),
    // so PUT returns 409 with the authoritative rev 2 snapshot.
    await storage.write({
      api_base_url: "https://test.invalid",
      saved_at: new Date().toISOString(),
      machine_token: "tsm_conflict",
      agent_session_token: "ts_agent_conflict_old",
      account_id: "acct_concurrent_prefs",
      consent_skillify_telemetry: false,
      consent_operator_inbox_otp: true,
      preferences_revision: 1,
      pending_preferences: {
        registry_enabled: { value: false, base_revision: 1 },
        consent_operator_inbox_otp: { value: true, base_revision: 1 },
      },
    });
    vi.mocked(installPoll).mockResolvedValueOnce({
      status: "claimed",
      agent_session_token: "ts_agent_conflict_new",
      account_id: "acct_concurrent_prefs",
      install_preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: false,
        revision: 1,
      },
    } as never);
    const conflictCalls: Array<Record<string, unknown>> = [];
    const conflictFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      conflictCalls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          error: "revision_conflict",
          preferences: {
            registry_enabled: true,
            consent_operator_inbox_otp: false,
            revision: 2,
          },
        }),
        { status: 409 },
      );
    });
    try {
      await connect({
        command: "connect",
        target: "claude-code",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: true,
        noRegistry: false,
        noInteractive: true,
      });
    } finally {
      conflictFetch.mockRestore();
    }
    expect(conflictCalls).toEqual([{ expected_revision: 1, registry_enabled: false }]);
    const reconciledConflict = await storage.read("acct_concurrent_prefs");
    expect(reconciledConflict?.consent_skillify_telemetry).toBe(true);
    expect(reconciledConflict?.consent_operator_inbox_otp).toBe(false);
    expect(reconciledConflict?.preferences_revision).toBe(2);
    expect(reconciledConflict?.pending_preferences).toBeUndefined();
    expectSquireConfig(
      await readSquireConfig("claude-code"),
      "claude-code",
      true,
      "acct_concurrent_prefs",
    );

    // Part B: Successful write of registry_enabled: false (rev 2 -> rev 3) MUST NOT
    // promote an unrelated unchecked pending edit (consent_operator_inbox_otp: true
    // based on rev 2) onto rev 3.
    const origStdinTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    vi.mocked(confirm)
      .mockResolvedValueOnce(false) // disable registry (synced over agent bearer)
      .mockResolvedValueOnce(true) // attempt to enable inbox OTP locally (NOT sent over agent bearer)
      .mockResolvedValueOnce(true); // Save these settings?
    const settingsFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          revision: 3,
          preferences: {
            registry_enabled: false,
            consent_operator_inbox_otp: false,
            revision: 3,
          },
        }),
        { status: 200 },
      ),
    );
    try {
      await settings({
        command: "settings",
        target: "claude-code",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: origStdinTTY, configurable: true });
      settingsFetch.mockRestore();
    }
    const afterPartialSync = await storage.read("acct_concurrent_prefs");
    expect(afterPartialSync?.preferences_revision).toBe(3);
    expect(afterPartialSync?.pending_preferences).toEqual({
      // Unchecked edit stays pinned to base_revision 2, NEVER promoted to 3!
      consent_operator_inbox_otp: { value: true, base_revision: 2 },
    });

    // On subsequent re-pair at server rev 3, the unchecked rev-2 edit is superseded by rev 3.
    vi.mocked(installPoll).mockResolvedValueOnce({
      status: "claimed",
      agent_session_token: "ts_agent_after_partial",
      account_id: "acct_concurrent_prefs",
      install_preferences: {
        registry_enabled: false,
        consent_operator_inbox_otp: false,
        revision: 3,
      },
    } as never);
    await connect({
      command: "connect",
      target: "claude-code",
      apiBase: "https://test.invalid",
      skipBrowser: false,
      forceRelogin: true,
      noRegistry: false,
      noInteractive: true,
    });
    const afterSupersede = await storage.read("acct_concurrent_prefs");
    expect(afterSupersede?.consent_skillify_telemetry).toBe(false);
    expect(afterSupersede?.consent_operator_inbox_otp).toBe(false);
    expect(afterSupersede?.preferences_revision).toBe(3);
    expect(afterSupersede?.pending_preferences).toBeUndefined();

    // Part C: `settings` hitting a direct 409 revision conflict reconciles BOTH
    // preferences and MCP config against the authoritative server snapshot.
    await storage.write({
      api_base_url: "https://test.invalid",
      saved_at: new Date().toISOString(),
      machine_token: "tsm_conflict",
      agent_session_token: "ts_agent_after_partial",
      account_id: "acct_concurrent_prefs",
      consent_skillify_telemetry: true,
      consent_operator_inbox_otp: true,
      preferences_revision: 3,
    });
    const origStdinTTY2 = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    vi.mocked(confirm)
      .mockResolvedValueOnce(false) // opt out of registry based on rev 3
      .mockResolvedValueOnce(true) // keep inbox OTP on
      .mockResolvedValueOnce(true); // Save these settings?
    const settingsConflictPayloads: Array<Record<string, unknown>> = [];
    const settingsConflictFetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_input, init) => {
        settingsConflictPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            error: "revision_conflict",
            preferences: {
              registry_enabled: true,
              consent_operator_inbox_otp: false,
              revision: 4,
            },
          }),
          { status: 409 },
        );
      });
    try {
      await settings({
        command: "settings",
        target: "claude-code",
        apiBase: "https://test.invalid",
        skipBrowser: false,
        forceRelogin: false,
        noRegistry: false,
        noInteractive: false,
      });
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: origStdinTTY2, configurable: true });
      settingsConflictFetch.mockRestore();
    }
    expect(settingsConflictPayloads).toEqual([{ expected_revision: 3, registry_enabled: false }]);
    const afterSettingsConflict = await storage.read("acct_concurrent_prefs");
    expect(afterSettingsConflict?.consent_skillify_telemetry).toBe(true);
    expect(afterSettingsConflict?.consent_operator_inbox_otp).toBe(false);
    expect(afterSettingsConflict?.preferences_revision).toBe(4);
    expect(afterSettingsConflict?.pending_preferences).toBeUndefined();
    expectSquireConfig(
      await readSquireConfig("claude-code"),
      "claude-code",
      true,
      "acct_concurrent_prefs",
    );
  });
});

describe("connect profile selection", () => {
  it("does not settle an unbound default from a named account's session", async () => {
    const work = path.join(tmpHome, ".trusty-squire", "profiles", "work");
    await rebindBrokerProfileAccount(work, "acct_work");
    await (
      await openSessionStorage()
    ).write({
      api_base_url: "https://test.invalid",
      saved_at: new Date().toISOString(),
      machine_token: "fixture",
      agent_session_token: "fixture",
      account_id: "acct_work",
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("[]"));
    vi.mocked(requestBrokerCeremony).mockImplementation(async (_, request) =>
      pendingCeremony(request),
    );
    try {
      await connect(parseArgs(["connect", "--no-wait"]));
      expect(lastCeremonyStart().profile).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("uses the single broker, isolates relogin and settles against each binding", async () => {
    const root = process.env.TRUSTY_SQUIRE_PROFILE_DIR!;
    const work = path.join(tmpHome, ".trusty-squire", "profiles", "work");
    const storage = await openSessionStorage();
    await rebindBrokerProfileAccount(root, "acct_A");
    const session = {
      api_base_url: "https://test.invalid",
      saved_at: new Date().toISOString(),
      machine_token: "fixture",
      agent_session_token: "fixture",
      account_id: "acct_A",
      consent_skillify_telemetry: true,
      consent_operator_inbox_otp: true,
    };
    await storage.write(session);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("[]"));
    vi.mocked(requestBrokerCeremony).mockImplementation(async (_, request) =>
      emulateBrokerCeremony(work, request),
    );
    const channel = captureMachineChannel();
    try {
      const named = ["connect", "--profile=work", "--json"];
      await connect(parseArgs(named));
      expect(installBrokerService).toHaveBeenLastCalledWith(root);
      expect(requestBrokerCeremony).toHaveBeenLastCalledWith(
        root,
        expect.objectContaining({ action: "start", profile: "work" }),
      );
      expect(channel.reports().map((r) => r.profile_name)).toEqual(["work", "work", "work"]);
      expect(await readBrokerAccountBinding(work)).toBe("acct_test");
      await connect(parseArgs(named));
      expect(channel.terminal()).toMatchObject({
        profile_name: "work",
        account: { id: "acct_test" },
      });
      await connect(parseArgs(["connect", "--json"]));
      expect(channel.terminal()).toMatchObject({ account: { id: "acct_A" } });
      expect(channel.terminal()).not.toHaveProperty("profile_name");
      const previousSelection = process.env.TRUSTY_SQUIRE_PROFILE;
      process.env.TRUSTY_SQUIRE_PROFILE = "default";
      try {
        await connect(parseArgs(["connect", "--json"]));
        expect(channel.terminal()).toMatchObject({ account: { id: "acct_A" } });
        expect(channel.terminal()).not.toHaveProperty("profile_name");
      } finally {
        if (previousSelection === undefined) delete process.env.TRUSTY_SQUIRE_PROFILE;
        else process.env.TRUSTY_SQUIRE_PROFILE = previousSelection;
      }
      await connect(parseArgs([...named, "--force-relogin"]));
      expect(clearBrowserProfile).toHaveBeenLastCalledWith(work);
      expect(clearProviderCookies).toHaveBeenLastCalledWith(work);
      expect(await readBrokerAccountBinding(root)).toBe("acct_A");
    } finally {
      channel.restore();
      fetchSpy.mockRestore();
    }
  });

  it("refreshes SKILL.md on bound harnesses that --profile=<name> leaves bound", async () => {
    const root = process.env.TRUSTY_SQUIRE_PROFILE_DIR!;
    const work = path.join(tmpHome, ".trusty-squire", "profiles", "work");
    const targets = ["claude-code", "codex", "cursor"] as const;
    const bindings = Object.fromEntries(
      targets.map((target) => [
        target,
        {
          TRUSTY_SQUIRE_AGENT_IDENTITY: target,
          TRUSTY_SQUIRE_ACCOUNT_ID: "acct_A",
          TRUSTY_SQUIRE_PROFILE_DIR: root,
        },
      ]),
    );
    for (const target of targets) {
      await AGENTS[target].writeConfig({ ...resolveServerLaunch(), env: bindings[target]! });
    }
    const staleSkills = async () => {
      for (const target of targets) {
        const skillPath = AGENTS[target].skill_path();
        await fs.mkdir(path.dirname(skillPath), { recursive: true });
        await fs.writeFile(skillPath, "outdated skill");
      }
    };
    const bundledSkill = await fs.readFile(bundledSkillPath(), "utf8");
    const expectRefreshedAndBound = async () => {
      for (const target of targets) {
        expect(await AGENTS[target].readConfigEnv()).toEqual(bindings[target]);
        expect(await fs.readFile(AGENTS[target].skill_path(), "utf8")).toBe(bundledSkill);
      }
    };
    const detectSpies = Object.values(AGENTS).map((agent) =>
      vi
        .spyOn(agent, "detect")
        .mockResolvedValue((targets as readonly string[]).includes(agent.target)),
    );
    await rebindBrokerProfileAccount(root, "acct_A");
    await (
      await openSessionStorage()
    ).write({
      api_base_url: "https://test.invalid",
      saved_at: new Date().toISOString(),
      machine_token: "fixture",
      agent_session_token: "fixture",
      account_id: "acct_A",
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("[]"));
    vi.mocked(requestBrokerCeremony).mockImplementation(async (_, request) =>
      emulateBrokerCeremony(work, request),
    );
    const channel = captureMachineChannel();
    try {
      // Ceremony handoff: the named profile has no account yet.
      await staleSkills();
      await connect(parseArgs(["connect", "--profile=work", "--json"]));
      expect(await readBrokerAccountBinding(work)).toBe("acct_test");
      await expectRefreshedAndBound();
      // Already connected: the named profile settles without a ceremony.
      await staleSkills();
      await connect(parseArgs(["connect", "--profile=work", "--json"]));
      expect(channel.terminal()).toMatchObject({
        profile_name: "work",
        account: { id: "acct_test" },
      });
      await expectRefreshedAndBound();
    } finally {
      channel.restore();
      fetchSpy.mockRestore();
      detectSpies.forEach((spy) => spy.mockRestore());
    }
  });

  it("prints the single-use link for named desktop sign-in without waiting", async () => {
    vi.mocked(requestBrokerCeremony).mockImplementation(async (_, request) => {
      if (request.action !== "start") return { state: "none" };
      return {
        state: "live",
        reused: false,
        reservedProfile: true,
        confirm_url: request.confirmUrl,
        browser_location: { kind: "host_screen" },
      };
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await connect(parseArgs(["connect", "--new-profile=desk", "--target=codex", "--no-wait"]));
      expect(lastCeremonyStart().finalize.agentConfigs).toEqual([
        expect.objectContaining({ target: "codex", profileName: "desk" }),
      ]);
      const output = error.mock.calls.flat().join("\n");
      expect(output).toContain("Profile: desk");
      expect(output).toContain(lastCeremonyStart().confirmUrl);
      expect(output.indexOf("Profile: desk")).toBeLessThan(
        output.indexOf(lastCeremonyStart().confirmUrl),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("leaves a new reservation intact when an older waiter sees expiry", async () => {
    const dir = path.join(tmpHome, ".trusty-squire", "profiles", "work");
    const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit:${code}`);
    });
    vi.mocked(requestBrokerCeremony).mockImplementation(async (_, request) => {
      if (request.action === "get") {
        // The broker released the expired directory and another caller reserved it.
        await fs.rmdir(dir);
        await fs.mkdir(dir);
        return {
          state: "settled",
          confirm_url: request.confirmUrl!,
          outcome: "expired",
          reason: "expired",
        };
      }
      return pendingCeremony(request);
    });
    try {
      await expect(connect(parseArgs(["connect", "--new-profile=work"]))).rejects.toThrow("exit:1");
      expect((await fs.stat(dir)).isDirectory()).toBe(true);
    } finally {
      exit.mockRestore();
      if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
      else Reflect.deleteProperty(process.stdin, "isTTY");
      if (stdout) Object.defineProperty(process.stdout, "isTTY", stdout);
      else Reflect.deleteProperty(process.stdout, "isTTY");
    }
  });

  function pendingCeremony(request: CeremonyRequest): CeremonyView {
    if (request.action !== "start") return { state: "none" };
    return {
      state: "live",
      reused: false,
      ...(request.reservedProfile ? { reservedProfile: true as const } : {}),
      confirm_url: request.confirmUrl,
      browser_location: { kind: "none" },
    };
  }

  it("retains detached reservations and releases failed starts without reusing an occupied name", async () => {
    const root = path.join(tmpHome, ".trusty-squire", "profiles");
    const fresh = (name: string) =>
      connect(parseArgs(["connect", "--new-profile", name, "--no-wait"]));
    vi.mocked(requestBrokerCeremony).mockImplementation(async (_, request) =>
      pendingCeremony(request),
    );
    const attempts = await Promise.allSettled([fresh("work"), fresh("work")]);
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === "rejected");
    expect(rejected?.reason.message).toContain('Profile "work" already exists');
    expect(lastCeremonyStart().profile).toBe("work");
    const calls = vi.mocked(requestBrokerCeremony).mock.calls.length;
    await expect(fresh("work")).rejects.toThrow("Use --profile-name=work");
    expect(requestBrokerCeremony).toHaveBeenCalledTimes(calls);
    refuseCeremonyStart(new Error("start failed"));
    await expect(fresh("staging")).rejects.toThrow("start failed");
    expect(lastCeremonyStart().profile).toBe("staging");
    expect((await fs.stat(path.join(root, "work"))).isDirectory()).toBe(true);
    await expect(fs.stat(path.join(root, "staging"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
