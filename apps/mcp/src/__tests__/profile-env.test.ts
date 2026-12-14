// TRUSTY_SQUIRE_PROFILE=<name> pins a process to a named profile and the
// account bound to it. The hazard is a silent fallback: a harness meant to run
// as the `testing` account acting as the default account instead. Every case
// below asserts the pinned path refuses rather than reading the default.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSession } from "../client.js";
import { BROKER_CAPABILITIES } from "../bot/broker/protocol.js";
import type { OperatorRpcTransport } from "../bot/broker/forwarder.js";
import { brokerAccountBindingPath } from "../bot/broker/account-binding.js";
import { resolveProfileFromEnv } from "../profile-env.js";
import { createSessionGuard } from "../session-guard.js";
import { SessionStore } from "../session.js";
import { listenBroker } from "../bot/broker/transport.js";
import { BrokerRefusal } from "../bot/broker/refusal.js";

const DEFAULT_ACCOUNT = "01DEFAULTACCOUNT0000000000";
const TESTING_ACCOUNT = "01TESTINGACCOUNT0000000000";

let dir: string;
let profilesRoot: string;
let sessionFile: string;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "TRUSTY_SQUIRE_PROFILE",
  "TRUSTY_SQUIRE_ACCOUNT_ID",
  "TRUSTY_SQUIRE_PROFILES_DIR",
  "TRUSTY_SQUIRE_PROFILE_DIR",
  "XDG_CONFIG_HOME",
] as const;

function entry(accountId: string, token: string) {
  return {
    api_base_url: "http://api",
    saved_at: "2026-12-13T00:00:00.000Z",
    account_id: accountId,
    agent_session_token: token,
  };
}

async function bindProfile(name: string, accountId: string): Promise<void> {
  const profileDir = path.join(profilesRoot, name);
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(
    brokerAccountBindingPath(profileDir),
    JSON.stringify({ version: 1, accountId }),
  );
}

beforeEach(async () => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "ts-profile-env-"));
  profilesRoot = path.join(dir, "profiles");
  await fs.mkdir(profilesRoot, { recursive: true });
  const defaultDir = path.join(dir, "chrome-profile");
  process.env.TRUSTY_SQUIRE_PROFILE_DIR = defaultDir;
  await fs.mkdir(defaultDir);
  await fs.writeFile(
    brokerAccountBindingPath(defaultDir),
    JSON.stringify({ version: 1, accountId: DEFAULT_ACCOUNT }),
  );
  process.env.TRUSTY_SQUIRE_PROFILES_DIR = profilesRoot;
  process.env.XDG_CONFIG_HOME = path.join(dir, "config");
  sessionFile = path.join(dir, "config", "trusty-squire", "session.json");
  const store = new SessionStore(sessionFile);
  await store.write(entry(DEFAULT_ACCOUNT, "tok_default"));
  await store.write(entry(TESTING_ACCOUNT, "tok_testing"));
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await fs.rm(dir, { recursive: true, force: true });
});

describe("resolveProfileFromEnv", () => {
  it.each([undefined, "", "  ", "default"])("treats %j as the default profile", (value) => {
    expect(resolveProfileFromEnv(value === undefined ? {} : { TRUSTY_SQUIRE_PROFILE: value })).toBe(
      undefined,
    );
  });

  it("returns a valid named slug", () => {
    expect(resolveProfileFromEnv({ TRUSTY_SQUIRE_PROFILE: " testing " })).toBe("testing");
  });

  it.each(["../etc", "/abs", "UPPER", "a/b"])("rejects %j as invalid_profile", (value) => {
    expect(() => resolveProfileFromEnv({ TRUSTY_SQUIRE_PROFILE: value })).toThrow(
      expect.objectContaining({ code: "invalid_profile" }),
    );
  });
});

describe("createSessionGuard with TRUSTY_SQUIRE_PROFILE", () => {
  const storeSpy = () => {
    const store = new SessionStore(sessionFile);
    const read = vi.spyOn(store, "read");
    return { store, read, openStorage: async () => store };
  };

  it("binds the named profile's account, not the default", async () => {
    await bindProfile("testing", TESTING_ACCOUNT);
    process.env.TRUSTY_SQUIRE_PROFILE = "testing";
    const { openStorage, read } = storeSpy();
    const guard = createSessionGuard({ openStorage });
    expect(await guard.bind()).toMatchObject({ account_id: TESTING_ACCOUNT });
    expect(guard.boundAccountId()).toBe(TESTING_ACCOUNT);
    expect(read).not.toHaveBeenCalledWith();
    expect(await guard.inspect()).toEqual({ problem: null });
  });

  it("refuses a missing profile without reading the default account", async () => {
    process.env.TRUSTY_SQUIRE_PROFILE = "missing";
    const { openStorage, read } = storeSpy();
    const guard = createSessionGuard({ openStorage });
    await expect(guard.bind()).rejects.toMatchObject({
      code: "profile_unbound",
      message: expect.stringContaining("connect --new-profile=missing"),
    });
    const report = await guard.inspect();
    expect(report.problem?.code).toBe("profile_unbound");
    expect(report.problem?.message).toContain("missing");
    expect(read).not.toHaveBeenCalled();
    expect(guard.boundAccountId()).toBeNull();
  });

  it("refuses a profile directory with no account binding", async () => {
    await fs.mkdir(path.join(profilesRoot, "testing"), { recursive: true });
    process.env.TRUSTY_SQUIRE_PROFILE = "testing";
    const { openStorage, read } = storeSpy();
    await expect(createSessionGuard({ openStorage }).bind()).rejects.toMatchObject({
      code: "profile_unbound",
    });
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses an invalid slug before touching disk", async () => {
    process.env.TRUSTY_SQUIRE_PROFILE = "../etc";
    const openStorage = vi.fn(async () => new SessionStore(sessionFile));
    const guard = createSessionGuard({ openStorage });
    await expect(guard.bind()).rejects.toMatchObject({ code: "invalid_profile" });
    expect((await guard.inspect()).problem?.code).toBe("invalid_profile");
    expect(openStorage).not.toHaveBeenCalled();
  });

  it("reports a pinned account whose session is gone instead of staying quiet", async () => {
    await bindProfile("testing", TESTING_ACCOUNT);
    process.env.TRUSTY_SQUIRE_PROFILE = "testing";
    const store = new SessionStore(sessionFile);
    await store.clear(TESTING_ACCOUNT);
    const guard = createSessionGuard({ openStorage: async () => store });
    expect(await guard.bind()).toBeNull();
    expect((await guard.inspect()).problem?.code).toBe("account_session_missing");
  });

  it("treats TRUSTY_SQUIRE_PROFILE=default as unset", async () => {
    process.env.TRUSTY_SQUIRE_PROFILE = "default";
    const guard = createSessionGuard({ openStorage: async () => new SessionStore(sessionFile) });
    expect(await guard.bind()).toMatchObject({ account_id: DEFAULT_ACCOUNT });
  });

  it("uses the profile binding when the launch environment carries an old account ID", async () => {
    await bindProfile("testing", TESTING_ACCOUNT);
    process.env.TRUSTY_SQUIRE_PROFILE = "testing";
    process.env.TRUSTY_SQUIRE_ACCOUNT_ID = DEFAULT_ACCOUNT;
    const guard = createSessionGuard({ openStorage: async () => new SessionStore(sessionFile) });
    expect(await guard.bind()).toMatchObject({ account_id: TESTING_ACCOUNT });
  });

  it("lets a pinned account id win over an explicit profile", async () => {
    const guard = createSessionGuard({
      openStorage: async () => new SessionStore(sessionFile),
      accountId: DEFAULT_ACCOUNT,
      profile: "missing",
    });
    expect(await guard.bind()).toMatchObject({ account_id: DEFAULT_ACCOUNT });
    expect(await guard.inspect()).toEqual({ problem: null });
  });

  it("ignores the env when the caller opts out (the shared broker)", async () => {
    process.env.TRUSTY_SQUIRE_PROFILE = "missing";
    const guard = createSessionGuard({
      openStorage: async () => new SessionStore(sessionFile),
      profile: null,
    });
    expect(await guard.bind()).toMatchObject({ account_id: DEFAULT_ACCOUNT });
  });
});

describe("openSession with TRUSTY_SQUIRE_PROFILE", () => {
  function fakeTransport() {
    const opened: Array<Record<string, unknown> | undefined> = [];
    const transport: OperatorRpcTransport = {
      capabilities: async () => BROKER_CAPABILITIES,
      assertRpcV1: async () => undefined,
      openReplSession: async (_url, _id, _signal, _notify, options) => {
        opened.push(options as Record<string, unknown> | undefined);
        return { sessionId: "sess_1", observation: {} };
      },
      rpc: async () => ({ rpcVersion: 1, ok: true }) as never,
      abortRpc: async () => undefined,
      createRpcClient: async () => ({ call: async () => ({}), abort: async () => undefined }),
      closeReplSession: async () => ({}),
      hasSession: () => true,
      defaultSessionId: () => "sess_1",
    };
    return { transport, opened };
  }

  it("opens the env profile once its account is bound", async () => {
    await bindProfile("testing", TESTING_ACCOUNT);
    process.env.TRUSTY_SQUIRE_PROFILE = "testing";
    const { transport, opened } = fakeTransport();
    const session = await openSession({ url: "https://example.test", transport });
    expect(opened[0]).toMatchObject({ profile: "testing" });
    await session.close();
  });

  it("refuses an unbound env profile before reaching the broker", async () => {
    process.env.TRUSTY_SQUIRE_PROFILE = "testing";
    const { transport, opened } = fakeTransport();
    const capabilities = vi.spyOn(transport, "capabilities");
    await expect(openSession({ url: "https://example.test", transport })).rejects.toMatchObject({
      code: "profile_unbound",
    });
    expect(capabilities).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });

  it("refuses an invalid env profile", async () => {
    process.env.TRUSTY_SQUIRE_PROFILE = "../etc";
    const { transport } = fakeTransport();
    await expect(openSession({ url: "https://example.test", transport })).rejects.toMatchObject({
      code: "invalid_profile",
    });
  });

  it("lets an explicit profile or ephemeral context override the env", async () => {
    await bindProfile("work", DEFAULT_ACCOUNT);
    process.env.TRUSTY_SQUIRE_PROFILE = "testing";
    const { transport, opened } = fakeTransport();
    await (await openSession({ url: "https://example.test", transport, profile: "work" })).close();
    await (await openSession({ url: "https://example.test", transport, ephemeral: true })).close();
    expect(opened[0]).toMatchObject({ profile: "work" });
    expect(opened[1]).toMatchObject({ ephemeral: true });
    expect(opened[1]).not.toHaveProperty("profile");
  });

  it("refuses an explicit named profile with no binding before reaching the broker", async () => {
    // No broker listens here: the refusal must come before any connection.
    const socketPath = path.join(dir, "absent.sock");
    await expect(
      openSession({ url: "https://example.test", socketPath, profile: "work" }),
    ).rejects.toMatchObject({ code: "profile_unbound" });
  });

  it("leaves account selection to an injected transport for an explicit profile", async () => {
    const { transport, opened } = fakeTransport();
    await (await openSession({ url: "https://example.test", transport, profile: "work" })).close();
    expect(opened[0]).toMatchObject({ profile: "work" });
  });

  it.each(["explicit", "env"] as const)(
    "sends the %s profile's bound account to the broker",
    async (source) => {
      await bindProfile("work", TESTING_ACCOUNT);
      if (source === "env") process.env.TRUSTY_SQUIRE_PROFILE = "work";
      process.env.TRUSTY_SQUIRE_PROFILE_DIR = path.join(dir, "chrome-profile");
      const sock = path.join(dir, "broker.sock");
      const opens: Array<Record<string, unknown>> = [];
      const connects: Array<Record<string, unknown>> = [];
      const listener = await listenBroker(sock, {
        connected: (_principal, params) => {
          connects.push(params as Record<string, unknown>);
          return { capabilities: BROKER_CAPABILITIES };
        },
        call: async (_principal, method, params) => {
          if (method === "open") opens.push(params);
          throw new BrokerRefusal("stop", "fixture");
        },
        disconnect: async () => undefined,
      });
      try {
        await expect(
          openSession({
            url: "https://example.test",
            socketPath: sock,
            ...(source === "explicit" ? { profile: "work" } : {}),
          }),
        ).rejects.toMatchObject({ code: "stop" });
      } finally {
        await listener.close();
        delete process.env.TRUSTY_SQUIRE_PROFILE_DIR;
      }
      expect(opens).toHaveLength(1);
      expect(opens[0]).toMatchObject({
        profile: "work",
        account: expect.objectContaining({ accountId: TESTING_ACCOUNT }),
      });
    },
  );

  it("leaves the default profile alone for TRUSTY_SQUIRE_PROFILE=default", async () => {
    process.env.TRUSTY_SQUIRE_PROFILE = "default";
    const { transport, opened } = fakeTransport();
    await (await openSession({ url: "https://example.test", transport })).close();
    expect(opened[0]).not.toHaveProperty("profile");
  });
});
