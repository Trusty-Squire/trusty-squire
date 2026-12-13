// `connect` is the ONE onboarding + re-auth pathway.
//
// Two defects are pinned here:
//  1. Nothing may hand a user (or a host agent) the removed `login` command —
//     not the CLI dispatcher, not a help line, not a runtime remedy string.
//  2. An in-profile Google claim establishes the bot's Google session. A claim
//     in another browser still needs the bot profile to be checked.

import { describe, expect, it, vi } from "vitest";
import { runCli } from "../cli.js";
import {
  connectIncompleteMessage,
  decideConnectPreflight,
  decideConnectComplete,
  preflightUnverifiedMessage,
  providersConnectMustAwait,
  type ConnectIncompleteReason,
} from "../connect-report.js";
import type { SessionData } from "../../session.js";
import { openSessionStorage } from "../../session.js";

const boundSession: SessionData = {
  api_base_url: "https://api.example.test",
  saved_at: "2026-09-04T00:00:00.000Z",
  machine_token: "machine",
  agent_session_token: "agent",
  account_id: "account",
};

describe("the login subcommand is gone", () => {
  it("refuses to run it and names connect instead", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
      throw new Error(`exit:${code}`);
    });
    try {
      await expect(runCli(["login", "--provider=google"])).rejects.toThrow("exit:64");
      const message = String(warning.mock.calls.at(-1)?.[0] ?? "");
      expect(message).toContain("`login` has been removed");
      expect(message).toContain("connect");
    } finally {
      exit.mockRestore();
      warning.mockRestore();
    }
  });
});

describe("help routing", () => {
  it.each([
    { label: "--help", argv: ["--help"] },
    { label: "-h", argv: ["-h"] },
    { label: "help", argv: ["help"] },
    { label: "connect --help", argv: ["connect", "--help"] },
  ])("$label prints help without starting connect", async ({ argv }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runCli(argv);
      const output = warn.mock.calls.map(([line]) => String(line ?? "")).join("\n");
      expect(output).toContain("Commands");
      expect(output).not.toContain("--api-base=<url>");
      expect(output).toContain("TRUSTY_SQUIRE_API_BASE");
      expect(output).toContain("--account=<id>");
      expect(output).not.toContain("Setting up this machine");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("logout", () => {
  it("does not report clearing an account that is not installed", async () => {
    const storage = await openSessionStorage();
    await storage.write(boundSession);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await runCli(["logout", "--account=not-installed"]);
      expect(warn).toHaveBeenCalledWith("✓ No local session to clear.");
      expect(await storage.read("account")).toMatchObject({ agent_session_token: "agent" });
    } finally {
      warn.mockRestore();
    }
  });
});

describe("decideConnectPreflight", () => {
  it("treats a valid bound session as provisioned even when providers are empty or null", () => {
    expect(decideConnectPreflight(boundSession, true, null)).toEqual({
      kind: "provisioned",
      providers: null,
    });
    expect(decideConnectPreflight(boundSession, true, [])).toEqual({
      kind: "provisioned",
      providers: [],
    });
    expect(decideConnectPreflight(boundSession, true, ["github"])).toEqual({
      kind: "provisioned",
      providers: ["github"],
    });
    const message = preflightUnverifiedMessage("profile is in use");
    expect(message).toContain("profile is in use");
    expect(message).toContain("config was refreshed");
    expect(message).not.toContain("Already connected");
  });

  it("re-pairs an expired agent token even when the live probe failed", () => {
    expect(decideConnectPreflight(boundSession, false, null)).toEqual({ kind: "ceremony" });
  });
});

describe("providersConnectMustAwait matches the explicit provider refresh gate", () => {
  const cases: Array<undefined | "google" | "github"> = [undefined, "google", "github"];

  it("waits only for explicitly requested providers and satisfies decideConnectComplete", () => {
    expect(providersConnectMustAwait(undefined)).toEqual([]);
    expect(providersConnectMustAwait("google")).toEqual(["google"]);
    expect(providersConnectMustAwait("github")).toEqual(["github"]);
    for (const requested of cases) {
      const awaited = providersConnectMustAwait(requested);
      expect(decideConnectComplete(awaited, requested), `requested=${requested}`).toEqual({
        ok: true,
      });
    }
  });
});

describe("decideConnectComplete (no hard Google cookie gate)", () => {
  it("accepts claimed installs (including --skip-browser and non-Google logins) without Google cookies", () => {
    expect(decideConnectComplete(null, undefined, true)).toEqual({ ok: true });
    expect(decideConnectComplete(null, undefined, false)).toEqual({ ok: true });
    expect(decideConnectComplete([], undefined, false)).toEqual({ ok: true });
    expect(decideConnectComplete(["github"], undefined, false)).toEqual({ ok: true });
    expect(decideConnectComplete(["google"], undefined, false)).toEqual({ ok: true });
    expect(decideConnectComplete(["google", "github"], undefined, false)).toEqual({ ok: true });
  });

  it("gates only an explicitly requested --force-relogin=<provider>", () => {
    expect(decideConnectComplete([], "google", true)).toEqual({ ok: true });
    expect(decideConnectComplete([], "google", false)).toEqual({
      ok: false,
      reason: "requested_provider_missing",
    });
    expect(decideConnectComplete(["google"], "github")).toEqual({
      ok: false,
      reason: "requested_provider_missing",
    });
    expect(decideConnectComplete(null, "github")).toEqual({
      ok: false,
      reason: "probe_failed",
    });
    expect(decideConnectComplete(["google", "github"], "github")).toEqual({ ok: true });
  });
});

describe("connectIncompleteMessage", () => {
  const reasons: ConnectIncompleteReason[] = ["probe_failed", "requested_provider_missing"];

  it("always routes the fix back through connect, never the removed command", () => {
    for (const reason of reasons) {
      for (const skipBrowser of [false, true]) {
        const message = connectIncompleteMessage(reason, skipBrowser);
        expect(message).toContain("connect --force-relogin");
        expect(message).not.toContain("mcp login");
      }
    }
  });

  it("explains why --skip-browser can't establish an explicitly requested provider session", () => {
    expect(connectIncompleteMessage("requested_provider_missing", true, "github")).toContain(
      "--skip-browser",
    );
    expect(connectIncompleteMessage("requested_provider_missing", false, "github")).not.toContain(
      "--skip-browser",
    );
    expect(connectIncompleteMessage("requested_provider_missing", true, "github")).toContain(
      "connect --force-relogin=github",
    );
    expect(connectIncompleteMessage("requested_provider_missing", true, "github")).toContain(
      "fresh browser sign-in",
    );
  });
});
