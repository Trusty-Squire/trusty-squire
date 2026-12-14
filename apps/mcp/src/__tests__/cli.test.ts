// Covers parseArgs (the connect flags, and the removals that keep `connect`
// the one onboarding pathway).
//
// The 0.5.1 install flow does not have a separate runLoginStage —
// the bot's Chrome IS where the user signs in to confirm the install,
// so the provider session lands in the profile as a side effect of
// the install confirm itself.

import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { captureMachineChannel } from "./machine-channel.js";
import { parseArgs, resolveConnectTargetContext, runCli } from "../install/cli.js";
import { applyInstallPreferences } from "../install/ceremony-finalize.js";
import { openSessionStorage, type SessionData } from "../session.js";
import type { AgentDefinition } from "../install/agents.js";
import { CHROME_PROFILE_DIR, resolveNamedProfileDir } from "../bot/profile.js";
import { rebindBrokerProfileAccount } from "../install/broker-service.js";
import { recordProfileSignIn } from "../bot/provider-identity.js";

function configuredAgent(env: Record<string, string> | null): AgentDefinition {
  return {
    target: "hermes",
    display_name: "Hermes",
    config_path: () => "/synthetic/hermes.yaml",
    skill_path: () => "/synthetic/skills/trusty-squire/SKILL.md",
    detect: async () => true,
    readConfigEnv: async () => env,
    writeConfig: async () => undefined,
  };
}

describe("applyInstallPreferences (fresh interactive consent must win)", () => {
  const base: SessionData = {
    api_base_url: "https://x",
    saved_at: "t",
    consent_operator_inbox_otp: true, // the user just answered YES in the CLI
    consent_skillify_telemetry: true,
  };
  const stalePrefs = { registry_enabled: false, consent_operator_inbox_otp: false };

  it("interactive (applyServerPrefs=false): keeps the local consent, ignores stale server prefs", () => {
    const out = applyInstallPreferences(base, stalePrefs, false);
    expect(out.consent_operator_inbox_otp).toBe(true);
    expect(out.consent_skillify_telemetry).toBe(true);
  });
  it("non-interactive (applyServerPrefs=true): inherits the server prefs", () => {
    const out = applyInstallPreferences(base, stalePrefs, true);
    expect(out.consent_operator_inbox_otp).toBe(false);
    expect(out.consent_skillify_telemetry).toBe(false);
  });
  it("undefined server prefs → baseSession unchanged either way", () => {
    expect(applyInstallPreferences(base, undefined, true).consent_operator_inbox_otp).toBe(true);
  });
});

describe("parseArgs --skip-browser", () => {
  it("defaults skipBrowser false and sets it with --skip-browser", () => {
    expect(parseArgs(["connect"]).skipBrowser).toBe(false);
    expect(parseArgs(["connect", "--skip-browser"]).skipBrowser).toBe(true);
  });

  it("parses --force-relogin for account switching", () => {
    expect(parseArgs(["connect"]).forceRelogin).toBe(false);
    expect(parseArgs(["connect", "--force-relogin"]).forceRelogin).toBe(true);
  });

  it("parses --json without changing the default human path", () => {
    expect(parseArgs(["connect"]).json).toBeUndefined();
    expect(parseArgs(["connect", "--json"]).json).toBe(true);
  });

  it("parses --no-wait without a value", () => {
    expect(parseArgs(["connect"]).noWait).toBeUndefined();
    expect(parseArgs(["connect", "--no-wait"]).noWait).toBe(true);
    expect(() => parseArgs(["connect", "--no-wait=true"])).toThrow("Valid form: --no-wait");
  });

  // The clack picker draws on stdout, which --json owns.
  it("makes --json non-interactive so nothing else writes to the machine channel", () => {
    expect(parseArgs(["connect"]).noInteractive).toBe(false);
    expect(parseArgs(["connect", "--json"]).noInteractive).toBe(true);
  });
});

describe("parseArgs registry", () => {
  it("defaults registry participation on", () => {
    expect(parseArgs(["connect"]).noRegistry).toBe(false);
  });

  it("rejects removed registry flags and points to settings", async () => {
    expect(await expectDeprecatedExit(["connect", "--no-registry"])).toContain("settings");
    await expectDeprecatedExit(["connect", "--registry"]);
    await expectDeprecatedExit(["connect", "--registry-url=https://staging.registry.test"]);
  });
});

describe("parseArgs deprecated flags", () => {
  it("rejects the removed install alias", async () => {
    await expectDeprecatedExit(["install"]);
  });

  it("rejects removed compatibility flags", async () => {
    await expectDeprecatedExit(["connect", "--skip-login"]);
    await expectDeprecatedExit(["connect", "--skip-secondary"]);
    expect(await expectDeprecatedExit(["connect", "--api-base=https://example.test"])).toContain(
      "TRUSTY_SQUIRE_API_BASE",
    );
    expect(await expectDeprecatedExit(["connect", "--no-interactive"])).toContain("--json");
  });

  // ONE pathway: `login` and the two flags that existed only to serve it are
  // gone, and a user (or an agent reading a stale doc) that reaches for them
  // must be told to use connect instead of silently getting a working command.
  it("rejects the removed login subcommand and points at connect", async () => {
    const message = await expectDeprecatedExit(["login"]);
    expect(message).toContain("`login` has been removed");
    expect(message).toContain("connect");
  });

  it("rejects the login-only provider and profile-dir flags", async () => {
    expect(await expectDeprecatedExit(["connect", "--provider=google"])).toContain(
      "--force-relogin",
    );
    await expectDeprecatedExit(["connect", "--profile-dir=/tmp/profile"]);
  });
});

// `npx @trusty-squire/mcp --json --skip-login` runs the connect command —
// parseArgs defaults the command when no positional is given — so it owes an
// answer like every other connect exit. Matching argv[0] literally missed it.
// What it owes is NOT a connection state: a rejected flag says nothing about
// where a browser is, and a caller switching on `state` must never be told
// "no browser here is signed in" because it mistyped an argument.
describe("the machine channel on a usage failure", () => {
  it("answers for the bare invocation, not only the explicit `connect` word", async () => {
    const machine = captureMachineChannel();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
      throw new Error(`exit:${code}`);
    });
    try {
      await expect(runCli(["--json", "--skip-login"])).rejects.toThrow("exit:64");
      const answer = machine.terminal();
      expect(answer.error).toBe("usage");
      expect(answer.state).toBeUndefined();
      expect(answer.message).toContain("--skip-login");
    } finally {
      exit.mockRestore();
      error.mockRestore();
      machine.restore();
    }
  });

  it("reports an invalid relogin provider without a connection state", async () => {
    const machine = captureMachineChannel();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
      throw new Error(`exit:${code}`);
    });
    try {
      await expect(runCli(["connect", "--json", "--force-relogin=gogle"])).rejects.toThrow(
        "exit:64",
      );
      expect(machine.terminal()).toMatchObject({ error: "usage" });
      expect(machine.terminal().state).toBeUndefined();
    } finally {
      exit.mockRestore();
      warning.mockRestore();
      machine.restore();
    }
  });
});

describe("parseArgs --force-relogin", () => {
  it("supports the full-profile form", () => {
    const args = parseArgs(["connect", "--force-relogin"]);
    expect(args.forceRelogin).toBe(true);
    expect(args.forceReloginProvider).toBeUndefined();
  });

  it("supports provider-scoped relogin", () => {
    for (const argv of [
      ["connect", "--force-relogin=github"],
      ["connect", "--force-relogin", "github"],
    ]) {
      const args = parseArgs(argv);
      expect(args.forceRelogin).toBe(true);
      expect(args.forceReloginProvider).toBe("github");
    }
  });
});

describe("strict command flags", () => {
  it("selects named, default and new profiles", () => {
    for (const flag of ["--profile", "--profile-name"]) {
      expect(parseArgs(["connect", flag + "=work"]).profileName).toBe("work");
      const explicit = parseArgs(["connect", flag, "default"]);
      expect(explicit.profileName).toBeUndefined();
      expect(explicit.explicitProfileName).toBe("default");
    }
    for (const flags of [["--new-profile=work"], ["--new-profile", "work"]]) {
      expect(parseArgs(["connect", ...flags])).toMatchObject({
        newProfile: true,
        profileName: "work",
        explicitProfileName: "work",
      });
    }
    expect(parseArgs(["profiles", "--json"])).toMatchObject({ command: "profiles", json: true });
  });

  it("uses TRUSTY_SQUIRE_PROFILE only when no profile flag is given", () => {
    vi.stubEnv("TRUSTY_SQUIRE_PROFILE", "testing");
    try {
      expect(parseArgs(["connect"])).toMatchObject({
        profileName: "testing",
        explicitProfileName: "testing",
      });
      expect(parseArgs(["connect"]).newProfile).toBeUndefined();
      expect(parseArgs(["connect", "--new-profile=foo"])).toMatchObject({
        newProfile: true,
        profileName: "foo",
      });
      expect(parseArgs(["connect", "--profile-name=work"]).profileName).toBe("work");
      expect(parseArgs(["connect", "--profile", "default"])).toMatchObject({
        explicitProfileName: "default",
      });
      expect(parseArgs(["connect", "--profile", "default"]).profileName).toBeUndefined();
      expect(parseArgs(["logout"]).profileName).toBeUndefined();

      vi.stubEnv("TRUSTY_SQUIRE_PROFILE", "default");
      const fallback = parseArgs(["connect"]);
      expect(fallback.profileName).toBeUndefined();
      expect(fallback.explicitProfileName).toBeUndefined();

      vi.stubEnv("TRUSTY_SQUIRE_PROFILE", "../etc");
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(() => parseArgs(["connect"])).toThrow(/Invalid TRUSTY_SQUIRE_PROFILE/);
        expect(parseArgs(["connect", "--profile-name=work"]).profileName).toBe("work");
      } finally {
        warning.mockRestore();
        error.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("accepts valid flags for connect, settings, and logout", () => {
    for (const argv of [
      ["connect", "--target=claude-code"],
      ["connect", "--target", "claude-code"],
    ]) {
      expect(parseArgs(argv).target).toBe("claude-code");
    }
    expect(parseArgs(["settings", "--json"])).toMatchObject({
      command: "settings",
      json: true,
      noInteractive: true,
    });
    expect(parseArgs(["settings", "--skip-browser"])).toMatchObject({
      command: "settings",
      skipBrowser: true,
    });
    expect(parseArgs(["settings", "--no-interactive"])).toMatchObject({
      command: "settings",
      noInteractive: true,
    });
    for (const argv of [
      ["logout", "--account=account"],
      ["logout", "--account", "account"],
    ]) {
      expect(parseArgs(argv)).toMatchObject({ command: "logout", account: "account" });
    }
  });

  it.each([
    ...["../bad", "UPPER", ""].map((name) => ({
      argv: ["connect", "--profile-name=" + name],
      message: "Invalid profile",
    })),
    { argv: ["connect", "--new-profile"], message: "requires a name" },
    { argv: ["connect", "--new-profile", "--json"], message: "requires a name" },
    { argv: ["connect", "--new-profile=default"], message: "reserved" },
    { argv: ["connect", "--new-profile=../bad"], message: "Invalid profile" },
    { argv: ["connect", "--new-profile=UPPER"], message: "Invalid profile" },
    { argv: ["connect", "--new-profile=work", "--profile-name=work"], message: "cannot be combined" },
    { argv: ["connect", "--profile=work", "--new-profile=test"], message: "cannot be combined" },
    { argv: ["connect", "--targte=codex"], message: "Valid flags" },
    { argv: ["settings", "--target=codex"], message: "Valid flags" },
    { argv: ["logout", "--target=codex"], message: "Valid flags" },
    { argv: ["help", "--target=codex"], message: "Valid flags" },
    { argv: ["connect", "--target"], message: "Valid values" },
    { argv: ["settings", "--json=true"], message: "Valid form: --json" },
    { argv: ["logout", "--account"], message: "non-empty account id" },
    { argv: ["connect", "--target=not-an-agent"], message: "Valid values" },
    { argv: ["connect", "--target=constructor"], message: "Valid values" },
    { argv: ["constructor"], message: "Valid commands" },
    { argv: ["connect", "--force-relogin=gogle"], message: "google, github" },
    { argv: ["connect", "--force-relogin", "gogle"], message: "google, github" },
    { argv: ["connect", "--force-relogin="], message: "google, github" },
    { argv: ["connect", "--json=true"], message: "Valid form: --json" },
    {
      argv: ["connect", "--force-relogin=google", "--force-relogin"],
      message: "duplicate --force-relogin",
    },
  ])("rejects $argv with a one-line usage error", ({ argv, message }) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => parseArgs(argv)).toThrow(message);
      expect(warning).toHaveBeenCalledOnce();
      expect(String(warning.mock.calls[0]?.[0])).not.toContain("\n");
    } finally {
      warning.mockRestore();
    }
  });

  it("never widens an invalid scoped relogin into a full-profile relogin", () => {
    expect(() => parseArgs(["connect", "--force-relogin=gogle"])).toThrow("--force-relogin");
  });

  it.each([
    ["connect", "--targte=codex"],
    ["connect", "--force-relogin=gogle"],
    ["settings", "--target=codex"],
    ["logout", "--target=codex"],
    ["help", "--target=codex"],
  ])("exits 64 for an invalid %s option", async (command, flag) => {
    const message = await expectDeprecatedExit([command, flag]);
    expect(message).toContain(flag.split("=")[0]);
  });
});

describe("resolveConnectTargetContext", () => {
  it("reuses the selected target's recorded profile, account, and agent identity", async () => {
    await expect(
      resolveConnectTargetContext(
        "hermes",
        configuredAgent({
          TRUSTY_SQUIRE_PROFILE_DIR: "/synthetic/profiles/hermes",
          TRUSTY_SQUIRE_ACCOUNT_ID: "acct_hermes",
          TRUSTY_SQUIRE_AGENT_IDENTITY: "hermes-runtime",
        }),
        {},
      ),
    ).resolves.toEqual({
      profileDir: "/synthetic/profiles/hermes",
      accountId: "acct_hermes",
      agentIdentity: "hermes-runtime",
    });
  });

  it("gives documented caller env precedence over recorded target context", async () => {
    await expect(
      resolveConnectTargetContext(
        "hermes",
        configuredAgent({
          TRUSTY_SQUIRE_PROFILE_DIR: "/synthetic/profiles/hermes",
          TRUSTY_SQUIRE_ACCOUNT_ID: "acct_hermes",
          TRUSTY_SQUIRE_AGENT_IDENTITY: "hermes-runtime",
        }),
        {
          TRUSTY_SQUIRE_PROFILE_DIR: "/synthetic/override-profile",
          TRUSTY_SQUIRE_ACCOUNT_ID: "acct_override",
          TRUSTY_SQUIRE_AGENT_IDENTITY: "override-runtime",
        },
      ),
    ).resolves.toEqual({
      profileDir: "/synthetic/override-profile",
      accountId: "acct_override",
      agentIdentity: "override-runtime",
    });
  });

  it("preserves legacy first-connect defaults when the target has no config", async () => {
    await expect(resolveConnectTargetContext("hermes", configuredAgent(null), {})).resolves.toEqual(
      {
        profileDir: CHROME_PROFILE_DIR,
        agentIdentity: "hermes",
      },
    );
  });

  it("fails closed on an invalid configured context without logging its value", async () => {
    const secret = "secret-fixture-profile";
    const error = await resolveConnectTargetContext(
      "hermes",
      configuredAgent({ TRUSTY_SQUIRE_PROFILE_DIR: `  `, SECRET_FIXTURE: secret }),
      {},
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("TRUSTY_SQUIRE_PROFILE_DIR");
    expect(String(error)).not.toContain(secret);
  });
});

// Drives the real CLI boundary, because that is where the removal's exit code
// is observable. Returns the message printed to the user, so a caller can
// assert WHICH replacement the removal points at.
async function expectDeprecatedExit(argv: string[]): Promise<string> {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
    throw new Error(`exit:${code}`);
  });
  try {
    await expect(runCli(argv)).rejects.toThrow("exit:64");
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("✗"));
    return String(warning.mock.calls.at(-1)?.[0] ?? "");
  } finally {
    exit.mockRestore();
    warning.mockRestore();
  }
}

it("lists local identities and marks the most recent sign-in without printing paths or tokens", async () => {
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await runCli(["profiles"]);
    expect(output).toHaveBeenCalledWith(
      "No profiles connected yet. Run npx @trusty-squire/mcp connect.",
    );
    const work = resolveNamedProfileDir("work");
    const signedInAt = "2026-12-10T12:00:00.000Z";
    await rebindBrokerProfileAccount(work, "acct_work");
    await recordProfileSignIn(work, {
      accountId: "acct_previous",
      defaultGoogleEmail: "old@example.com",
      defaultGitHubUsername: "old",
      signedInGoogleEmails: ["old@example.com"],
    });
    await recordProfileSignIn(work, {
      accountId: "acct_work",
      signedInAt,
      signedInGitHubUsernames: ["worker"],
    });
    await (
      await openSessionStorage()
    ).write({
      account_id: "acct_work",
      saved_at: signedInAt,
      api_base_url: "https://api.invalid",
      machine_token: "test-machine",
      agent_session_token: "test-session",
    });
    output.mockClear();
    await runCli(["profiles", "--json"]);
    expect(output).toHaveBeenCalledOnce();
    expect(JSON.parse(output.mock.calls[0]![0])).toEqual({
      profiles: [
        {
          name: "default",
          connected: false,
          is_default: false,
          account_id: null,
          google_email: null,
          github_username: null,
          signed_in_at: null,
        },
        {
          name: "work",
          connected: true,
          is_default: true,
          account_id: "acct_work",
          google_email: null,
          github_username: "worker",
          signed_in_at: signedInAt,
        },
      ],
    });
    output.mockClear();
    await runCli(["profiles"]);
    expect(output.mock.calls.flat().join("\n")).toBe(
      "Trusty Squire\n\n  default  not connected\n* work     @worker   connected",
    );
    await recordProfileSignIn(work, { signedInAt, signedInGoogleEmails: ["prior@example.com"] });
    await recordProfileSignIn(work, {
      signedInAt: "2026-12-11T12:00:00.000Z",
      signedInGoogleEmails: ["current@example.com"],
    });
    output.mockClear();
    await runCli(["profiles"]);
    expect(output.mock.calls.flat().join("\n")).toContain(
      "* work     current@example.com   connected",
    );

    const storage = await openSessionStorage();
    await storage.write({ ...(await storage.read("acct_work"))!, account_id: "acct_legacy" });
    await writeFile(join(dirname(storage.path), "sessions", "acct_work.json"), "{");
    output.mockClear();
    await runCli(["profiles", "--json"]);
    expect(JSON.parse(output.mock.calls[0]![0]).profiles).toMatchObject([
      { name: "default", account_id: "acct_legacy", connected: true },
      { name: "work", account_id: "acct_work", connected: false },
    ]);
  } finally {
    output.mockRestore();
  }
});
