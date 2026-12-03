// The embedded signup kit owns no browser profile: it drives through the
// machine's one broker (see signup-broker.test.ts for the real IPC broker).
// These tests script that broker connection and the broker's sign-in ceremony.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CeremonyRequest, CeremonyView } from "../bot/broker/ceremony.js";
import type { DriveHandoff } from "../bot/operate-drive.js";
import type { SessionData } from "../session.js";
import {
  clearSignupSession,
  connectSignupProfile,
  createSignupSession,
  ensureSignupSession,
  readSignupSession,
  redactSecrets,
  runSignup,
  SignupConfigError,
  writeSignupSession,
  type CapturedCredential,
  type SignupConnectRuntime,
  type SignupHandoffEvent,
  type SignupOperator,
  type SignupSession,
} from "../signup.js";

const SAMPLE_SESSION: SignupSession = {
  apiBaseUrl: "https://api.example.test",
  registryBaseUrl: "https://registry.example.test",
  accountId: "acc_01JEMBEDDEDTEST",
  agentSessionToken: "agt_secret_session_token_value",
  machineToken: "mch_secret_machine_token_value",
  savedAt: "2026-11-26T20:00:00.000Z",
  consentOperatorInboxOtp: true,
};

function makeHandoff(overrides: Partial<DriveHandoff> = {}): DriveHandoff {
  return {
    status: "complete",
    session_id: "sess-1",
    trajectory: [],
    done: "Signed up and generated an API key",
    remaining: "",
    steps: 4,
    seconds: 3.2,
    jev_calls: 2,
    message: "Completed",
    ...overrides,
  };
}

interface Call {
  name: string;
  args: Record<string, unknown>;
}

/** A scripted broker connection: each operate_drive call takes the next reply. */
function scriptedOperator(
  drives: unknown[],
  extra: Partial<Record<string, (args: Record<string, unknown>) => unknown>> = {},
): SignupOperator & { calls: Call[]; closed: number } {
  const calls: Call[] = [];
  const operator = {
    calls,
    closed: 0,
    invoke: vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === "operate_drive") {
        const next = drives.shift();
        if (next === undefined) throw new Error("no scripted drive left");
        return next;
      }
      const handler = extra[name];
      if (handler !== undefined) return handler(args);
      if (name === "operate_finish") return { session_id: args.session_id, closed: true };
      if (name === "operate_extract") return { session_id: args.session_id, credentials: {} };
      throw new Error(`unexpected ${name}`);
    }),
    close: vi.fn(async () => {
      operator.closed += 1;
    }),
  };
  return operator;
}

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ts-embedded-signup-test-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("package subpath export metadata and runtime smoke test", () => {
  it("declares ./signup pointing to dist/signup.js and dist/signup.d.ts", () => {
    const pkgPath = resolve(import.meta.dirname, "../../package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      exports?: Record<string, { types?: string; import?: string }>;
      files?: string[];
    };
    expect(pkg.exports?.["./signup"]).toEqual({
      types: "./dist/signup.d.ts",
      import: "./dist/signup.js",
    });
    expect(pkg.files).toContain("dist");
  });

  it("compiles dist/signup.js + dist/signup.d.ts and resolves @trusty-squire/mcp/signup via Node exports", () => {
    const pkgRoot = resolve(import.meta.dirname, "../..");
    const distJs = join(pkgRoot, "dist", "signup.js");
    const distDts = join(pkgRoot, "dist", "signup.d.ts");
    const tscBin = join(
      pkgRoot,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "tsc.cmd" : "tsc",
    );
    if (!existsSync(distJs) || !existsSync(distDts)) {
      execFileSync(tscBin, ["-p", "tsconfig.build.json"], { cwd: pkgRoot, stdio: "pipe" });
    }
    expect(existsSync(distJs)).toBe(true);
    expect(existsSync(distDts)).toBe(true);
    expect(existsSync(join(pkgRoot, "dist", "signup", "isolation.d.ts"))).toBe(true);
    expect(existsSync(join(pkgRoot, "dist", "signup", "session-store.d.ts"))).toBe(true);

    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import * as mod from "@trusty-squire/mcp/signup";
         const required = [
           "connectSignupProfile",
           "createSignupSession",
           "ensureSignupSession",
           "runSignup",
           "readSignupSession",
           "writeSignupSession",
           "clearSignupSession",
           "redactSecrets",
         ];
         for (const name of required) {
           if (typeof mod[name] !== "function") throw new Error("missing export: " + name);
         }
         process.stdout.write(JSON.stringify(required));`,
      ],
      { cwd: pkgRoot, encoding: "utf8" },
    );
    expect(JSON.parse(out)).toContain("runSignup");
  }, 30_000);
});

describe("session files", () => {
  it("reads, writes (0600), and clears a session file at any path, Squire's own config directory included", async () => {
    vi.stubEnv("HOME", tempDir);
    const path = join(tempDir, ".config", "trusty-squire", "session.json");
    await writeSignupSession(path, SAMPLE_SESSION);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await readSignupSession(path)).toEqual(SAMPLE_SESSION);
    await clearSignupSession(path);
    expect(await readSignupSession(path)).toBeNull();
  });
});

function account(overrides: Partial<SessionData> = {}): SessionData {
  return {
    api_base_url: SAMPLE_SESSION.apiBaseUrl,
    saved_at: "2026-11-27T00:00:00.000Z",
    account_id: "acc_PROFILE",
    agent_session_token: "agt_profile_token",
    machine_token: "mch_profile_machine",
    ...overrides,
  };
}

function connectRuntime(overrides: Partial<SignupConnectRuntime> = {}): SignupConnectRuntime {
  return {
    fetchImpl: vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
    detectAsn: async () => null,
    issueMachineToken: vi.fn(async () => ({ machine_token: "mch_new_machine" })) as never,
    installInitiate: vi.fn(async () => ({
      confirm_url: "https://trustysquire.ai/install/confirm/abc",
      setup_code: "abc",
    })) as never,
    readProfileAccount: async () => null,
    readAccountSession: async () => null,
    detectProviders: async () => ["google"],
    hasDisplay: () => true,
    sleep: async () => undefined,
    ...overrides,
  };
}

describe("ensureSignupSession and connectSignupProfile", () => {
  it("reuses the caller's session when the profile is bound to its account and Google is live", async () => {
    const requestCeremony = vi.fn<(request: CeremonyRequest) => Promise<CeremonyView>>();
    const result = await ensureSignupSession(
      { existingSession: SAMPLE_SESSION },
      connectRuntime({ readProfileAccount: async () => SAMPLE_SESSION.accountId, requestCeremony }),
    );
    expect(result).toMatchObject({ status: "already_connected", session: SAMPLE_SESSION });
    expect(requestCeremony).not.toHaveBeenCalled();
  });

  it("adopts the profile's own account when the caller's session names another account", async () => {
    const sessionPath = join(tempDir, "app", "signup-session.json");
    const result = await ensureSignupSession(
      { existingSession: SAMPLE_SESSION, sessionPath },
      connectRuntime({
        readProfileAccount: async () => "acc_PROFILE",
        readAccountSession: async (id) => (id === "acc_PROFILE" ? account() : null),
      }),
    );
    expect(result.status).toBe("already_connected");
    if (result.status !== "already_connected") return;
    expect(result.session.accountId).toBe("acc_PROFILE");
    expect((await readSignupSession(sessionPath))?.accountId).toBe("acc_PROFILE");
  });

  it("starts the broker's sign-in ceremony when the token is rejected, and returns the session it claimed", async () => {
    let now = Date.parse("2026-11-28T10:00:00.000Z");
    const views: CeremonyView[] = [
      {
        state: "live",
        confirm_url: "https://trustysquire.ai/install/confirm/abc",
        browser_location: { kind: "virtual", url: "https://vnc.example.test/s/1" },
        reused: false,
      },
      { state: "live", confirm_url: "x", browser_location: { kind: "host_screen" }, reused: true },
      { state: "none" },
    ];
    const requests: CeremonyRequest[] = [];
    let claimedAt: string | null = null;
    const opened = vi.fn();
    const sessionPath = join(tempDir, "signup-session.json");
    const result = await ensureSignupSession(
      {
        existingSession: SAMPLE_SESSION,
        sessionPath,
        agentIdentity: "grunt",
        onSignInOpen: opened,
      },
      connectRuntime({
        fetchImpl: vi.fn(
          async () => new Response("{}", { status: 401 }),
        ) as unknown as typeof fetch,
        readProfileAccount: async () => SAMPLE_SESSION.accountId,
        now: () => now,
        sleep: async () => {
          now += 1_500;
          claimedAt ??= new Date(now).toISOString();
        },
        requestCeremony: async (request) => {
          requests.push(request);
          return request.action === "start" ? views[0]! : (views.shift() ?? { state: "none" });
        },
        readAccountSession: async () =>
          claimedAt === null
            ? account({ saved_at: "2026-01-01T00:00:00.000Z" })
            : account({ saved_at: claimedAt }),
      }),
    );
    expect(requests[0]).toMatchObject({
      action: "start",
      confirmUrl: "https://trustysquire.ai/install/confirm/abc",
      setupCode: "abc",
      finalize: { agentConfigs: [], baseSession: { machine_token: "mch_new_machine" } },
    });
    expect(opened).toHaveBeenCalledWith(
      expect.objectContaining({
        browserLocation: { kind: "virtual", url: "https://vnc.example.test/s/1" },
      }),
    );
    expect(result).toMatchObject({ status: "connected", providers: ["google"] });
    if (result.status !== "connected") return;
    expect(result.session.accountId).toBe("acc_PROFILE");
    expect((await readSignupSession(sessionPath))?.agentSessionToken).toBe("agt_profile_token");
  });

  it("reports an unshowable sign-in without waiting", async () => {
    const result = await connectSignupProfile(
      {},
      connectRuntime({
        requestCeremony: async () => ({
          state: "unshowable",
          confirm_url: "u",
          reason: "no display",
        }),
      }),
    );
    expect(result).toMatchObject({
      status: "unshowable",
      browserLocation: { kind: "unreachable", reason: "no display" },
    });
  });

  it("reports a sign-in that ended with no claimed account, and one cancelled by the caller", async () => {
    let state: CeremonyView = {
      state: "live",
      confirm_url: "u",
      browser_location: { kind: "host_screen" },
      reused: false,
    };
    const runtime = connectRuntime({
      requestCeremony: async (request) => {
        const view = state;
        if (request.action === "get") state = { state: "none" };
        return view;
      },
    });
    expect((await connectSignupProfile({}, runtime)).status).toBe("expired");
    const controller = new AbortController();
    state = {
      state: "live",
      confirm_url: "u",
      browser_location: { kind: "host_screen" },
      reused: false,
    };
    const cancelled = await connectSignupProfile(
      { signal: controller.signal, onSignInOpen: () => controller.abort() },
      runtime,
    );
    expect(cancelled.status).toBe("cancelled");
  });
});

describe("createSignupSession through the broker", () => {
  it("delivers a drive's captured key and invented login to the callbacks, redacts them, and never asks for a vault write", async () => {
    const key = "sk_live_EMBEDDED_SECRET_0123456789";
    const password = "Pw-invented-9f8e7d6c5b";
    const operator = scriptedOperator([
      {
        ...makeHandoff({ observation: { url: `https://app.example.test/keys?k=${key}` } as never }),
        message: `stored ${key}`,
        delivered_credentials: [
          {
            kind: "login",
            url: "https://app.example.test/signup",
            fields: { login: "me@example.test", password },
          },
          { kind: "api_key", url: "https://app.example.test/keys", fields: { api_key: key } },
        ],
      },
    ]);
    const captured: CapturedCredential[] = [];
    const logins: CapturedCredential[] = [];
    const session = await createSignupSession(
      {
        url: "https://app.example.test/signup",
        session: SAMPLE_SESSION,
        onCredentialCaptured: (credential) => {
          captured.push(credential);
        },
        onLoginCreated: (credential) => {
          logins.push(credential);
        },
      },
      { createOperator: () => operator },
    );
    const result = await session.drive({ goal: "Sign up and create an API key" });
    expect(captured.map((c) => c.fields)).toEqual([{ api_key: key }]);
    expect(logins.map((c) => c.fields.password)).toEqual([password]);
    expect(result.status).toBe("completed");
    expect(JSON.stringify(result)).not.toContain(key);
    expect(JSON.stringify(result)).not.toContain(password);
    expect(result.credentials.map((c) => c.source).sort()).toEqual(["extract", "invented_login"]);
    for (const call of operator.calls) expect(call.args).not.toHaveProperty("store");
    expect(operator.calls[0]).toMatchObject({
      name: "operate_drive",
      args: { url: "https://app.example.test/signup", goal: "Sign up and create an API key" },
    });
    await session.close();
  });

  it("reads the Copy source once when a completed drive delivered no key", async () => {
    const operator = scriptedOperator([makeHandoff()], {
      operate_extract: (args) => ({
        session_id: args.session_id,
        url: "https://app.example.test/keys",
        credentials: { api_key: "copied-key-value" },
      }),
    });
    const captured: CapturedCredential[] = [];
    const result = await runSignup(
      {
        url: "https://app.example.test",
        goal: "Create a key",
        session: SAMPLE_SESSION,
        onCredentialCaptured: (credential) => {
          captured.push(credential);
        },
      },
      { createOperator: () => operator },
    );
    expect(captured.map((c) => c.fields.api_key)).toEqual(["copied-key-value"]);
    expect(result.captured).toBe(true);
  });

  it("resumes the same broker session on a handoff with the answer and merged facts", async () => {
    const operator = scriptedOperator([
      makeHandoff({ status: "needs_value", field: "company", question: "Company?" }),
      makeHandoff({ status: "low_confidence", options: { k1: "Free", k2: "Pro" } }),
      makeHandoff(),
    ]);
    const facts = { email: "me@example.test" };
    const events: SignupHandoffEvent[] = [];
    const result = await runSignup(
      {
        url: "https://app.example.test",
        goal: "Sign up",
        facts,
        session: SAMPLE_SESSION,
        onCredentialCaptured: () => undefined,
        onHandoff: (event) => {
          events.push(event);
          return event.status === "needs_input" ? { facts: { company: "Acme" } } : { answer: "k1" };
        },
      },
      { createOperator: () => operator },
    );
    const drives = operator.calls.filter((call) => call.name === "operate_drive");
    expect(drives.map((call) => call.args.session_id)).toEqual([undefined, "sess-1", "sess-1"]);
    expect(drives[1]!.args.facts).toEqual({ email: "me@example.test", company: "Acme" });
    expect(drives[2]!.args.answer).toBe("k1");
    expect(facts).toEqual({ email: "me@example.test" });
    expect(events.map((e) => e.status)).toEqual(["needs_input", "low_confidence"]);
    expect(result.status).toBe("completed");
    expect(operator.calls.at(-1)).toMatchObject({
      name: "operate_finish",
      args: { session_id: "sess-1" },
    });
    expect(operator.closed).toBe(1);
  });

  it("maps drive statuses and keeps the session open across non-terminal pauses", async () => {
    const operator = scriptedOperator([
      makeHandoff({ status: "budget" }),
      makeHandoff({ status: "awaiting_human" }),
      makeHandoff({ status: "stuck", reason: "nothing to do" }),
    ]);
    const session = await createSignupSession(
      {
        url: "https://app.example.test",
        session: SAMPLE_SESSION,
        onCredentialCaptured: () => undefined,
      },
      { createOperator: () => operator },
    );
    expect((await session.drive({ goal: "g" })).status).toBe("budget_exceeded");
    expect((await session.drive({ goal: "g" })).status).toBe("needs_human");
    expect((await session.drive({ goal: "g" })).status).toBe("stuck");
    expect(operator.calls.some((call) => call.name === "operate_finish")).toBe(false);
    expect(session.sessionId).toBe("sess-1");
    await session.close();
    await session.close();
    expect(operator.calls.filter((call) => call.name === "operate_finish")).toHaveLength(1);
    expect(operator.closed).toBe(1);
  });

  it("clicks and observes the live page, redacting captured secrets", async () => {
    const key = "sk_live_OBSERVED_SECRET_7777777";
    const operator = scriptedOperator(
      [
        {
          ...makeHandoff({ status: "needs_value" }),
          delivered_credentials: [
            { kind: "api_key", url: "https://a.test", fields: { api_key: key } },
          ],
        },
      ],
      {
        operate_click: (args) => ({
          observation: {
            url: "https://a.test/next",
            dom: key,
            safe_table: [["@e:a", "b", `Copy ${key}`]],
          },
          ref: args.ref,
        }),
        operate_observe: () => ({
          url: "https://a.test/next",
          safe_table: [["@e:a", "b", `Copy ${key}`]],
        }),
      },
    );
    const session = await createSignupSession(
      { url: "https://a.test", session: SAMPLE_SESSION, onCredentialCaptured: () => undefined },
      { createOperator: () => operator },
    );
    await expect(session.click("@e:a")).rejects.toThrow(SignupConfigError);
    await session.drive({ goal: "g" });
    const clicked = await session.click("@e:a");
    expect(clicked.url).toBe("https://a.test/next");
    expect(JSON.stringify(clicked)).not.toContain(key);
    expect(clicked).not.toHaveProperty("dom");
    const observed = await session.observe("full");
    expect(JSON.stringify(observed)).not.toContain(key);
    expect(operator.calls.find((call) => call.name === "operate_observe")?.args).toEqual({
      session_id: "sess-1",
      format: "full",
    });
    await session.close();
  });

  it.each(["click", "extract", "bare extract"] as const)(
    "redacts a throwing callback during manual %s",
    async (verb) => {
      const key = verb === "bare extract" ? "Q!" : "test_manual_key_123456789";
      const reply = {
        url: "https://a.test",
        delivered_credentials: [
          { kind: "api_key", url: "https://a.test", fields: { api_key: key } },
        ],
        stored: true,
      };
      const operator = scriptedOperator([makeHandoff({ status: "needs_value" })], {
        operate_click: () => reply,
        operate_extract: (args) => {
          if (verb !== "bare extract") return reply;
          expect(args).toEqual({ session_id: "sess-1" });
          return { url: reply.url, credentials: { api_key: key }, error: "echo: " + key };
        },
        operate_observe: () => ({ url: "https://a.test", safe_table: [["a", "b", key]] }),
      });
      const callback = vi
        .fn()
        .mockRejectedValueOnce(new Error("storage rejected " + key))
        .mockResolvedValue(undefined);
      const session = await createSignupSession(
        { url: "https://a.test", session: SAMPLE_SESSION, onCredentialCaptured: callback },
        { createOperator: () => operator },
      );
      const capture = { store: { service: "fixture" }, source: { selector: "code" } };
      const run = () =>
        verb === "click"
          ? session.click("@create", { capture })
          : session.extract(verb === "extract" ? { capture } : undefined);
      await expect(run()).rejects.toMatchObject({ code: "session_not_started" });
      await session.drive({ goal: "signup" });
      await expect(run()).rejects.toThrow("storage rejected [REDACTED]");
      expect(JSON.stringify(await session.observe())).not.toContain(key);
      const result = await run();
      if (verb !== "bare extract") expect(result).toMatchObject({ stored: true });
      expect(result).not.toHaveProperty("credentials");
      expect(result).not.toHaveProperty("delivered_credentials");
      expect(JSON.stringify(result)).not.toContain(key);
      expect(callback).toHaveBeenCalledTimes(2);
      await session.close();
      await expect(run()).rejects.toMatchObject({ code: "session_closed" });
    },
  );

  it("drives a manual signup and delivers a login before releasing the session", async () => {
    const url = "https://a.test";
    const fields = { login: "fixture@example.test", password: "fixture-passphrase" };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onLoginCreated = vi.fn(async () => {
      await gate;
    });
    const operator = scriptedOperator([makeHandoff({ status: "needs_value" })], {
      operate_navigate: () => ({ url }),
      operate_type: () => ({ url }),
      operate_login: (args) =>
        args.action === "prepare_signup"
          ? { slots: { password: { slot: "password", preview: "masked", length: 18 } } }
          : { reference: "caller", delivered_credentials: [{ kind: "login", url, fields }] },
    });
    const session = await createSignupSession(
      { url, session: SAMPLE_SESSION, onLoginCreated, onCredentialCaptured: vi.fn() },
      { createOperator: () => operator },
    );
    await session.drive({ goal: "signup" });
    await session.navigate(url);
    expect(await session.prepareLogin()).toMatchObject({
      slots: { password: { slot: "password" } },
    });
    await session.type("@email", "fixture");
    await session.type("@password", { slot: "password" });
    const storing = session.storeLogin({ service: "fixture", login_hosts: ["a.test"] });
    try {
      await expect(session.navigate(url)).rejects.toMatchObject({ code: "session_busy" });
    } finally {
      release();
    }
    expect(await storing).toMatchObject({ reference: "caller" });
    expect(onLoginCreated).toHaveBeenCalledWith(expect.objectContaining({ kind: "login", fields }));
    expect(session.credentials).toHaveLength(1);
    expect(JSON.stringify(session.credentials)).not.toContain(fields.password);
    await session.close();
  });

  it("opens a proxied session with operate_start, then drives it", async () => {
    const operator = scriptedOperator([makeHandoff({ session_id: "sess-proxied" })], {
      operate_start: () => ({ session_id: "sess-proxied", url: "https://a.test" }),
    });
    const session = await createSignupSession(
      {
        url: "https://a.test",
        session: SAMPLE_SESSION,
        proxyUrl: "http://proxy.test:8080",
        onCredentialCaptured: () => undefined,
      },
      { createOperator: () => operator },
    );
    await session.drive({ goal: "g" });
    expect(operator.calls[0]).toEqual({
      name: "operate_start",
      args: { service_url: "https://a.test", proxy: "http://proxy.test:8080" },
    });
    expect(operator.calls[1]?.args.session_id).toBe("sess-proxied");
    await session.close();
  });

  it("finishes the broker session when the session signal aborts", async () => {
    const operator = scriptedOperator([makeHandoff({ status: "needs_value" })]);
    const controller = new AbortController();
    const session = await createSignupSession(
      {
        url: "https://a.test",
        session: SAMPLE_SESSION,
        signal: controller.signal,
        onCredentialCaptured: () => undefined,
      },
      { createOperator: () => operator },
    );
    await session.drive({ goal: "g" });
    controller.abort();
    await vi.waitFor(() => expect(operator.closed).toBe(1));
    expect(operator.calls.at(-1)).toMatchObject({
      name: "operate_finish",
      args: { session_id: "sess-1" },
    });
    expect(session.closed).toBe(true);
  });

  it("redacts a secret echoed by a failing callback and reports the failure", async () => {
    const key = "sk_live_CALLBACK_SECRET_123456";
    const operator = scriptedOperator([
      {
        ...makeHandoff(),
        delivered_credentials: [
          { kind: "api_key", url: "https://a.test", fields: { api_key: key } },
        ],
      },
    ]);
    const result = await runSignup(
      {
        url: "https://a.test",
        goal: "g",
        session: SAMPLE_SESSION,
        onCredentialCaptured: () => {
          throw new Error(`cannot store ${key}`);
        },
      },
      { createOperator: () => operator },
    );
    expect(result.status).toBe("failed");
    expect(result.reason).toContain("onCredentialCaptured callback failed");
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it("requires a complete session and a callback", async () => {
    await expect(
      createSignupSession({ url: "https://a.test", onCredentialCaptured: () => undefined }),
    ).rejects.toMatchObject({ code: "session_required" });
    await expect(
      createSignupSession({ url: "https://a.test", session: SAMPLE_SESSION } as never),
    ).rejects.toMatchObject({ code: "callback_required" });
  });
});

describe("redactSecrets", () => {
  it("redacts multiple secrets longest-first without leaving partial tails", () => {
    expect(
      redactSecrets("a sk_live_abcdef and sk_live_abc", ["sk_live_abc", "sk_live_abcdef"]),
    ).toBe("a [REDACTED] and [REDACTED]");
  });
});
