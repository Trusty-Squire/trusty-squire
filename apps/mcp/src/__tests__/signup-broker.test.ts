// The embedded signup kit against a real broker over real IPC: it owns no
// profile and never launches Chrome, it joins the machine's broker (starting
// one only when none is live), and the broker hands a drive's captured
// credentials back to the kit's own connection only.

import type * as SessionLifecycle from "../bot/session/lifecycle.js";
import type * as ProvisionSession from "../bot/provision-session.js";
import type * as OnDemand from "../bot/broker/on-demand.js";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api-client.js";

vi.mock("../bot/session/lifecycle.js", async (original) => ({
  ...(await original<typeof SessionLifecycle>()),
  sessionForCall: () => ({
    browser: { brokerTargetId: async () => "fixture-target", isConnected: () => true },
    pendingThreeDs: null,
    actionTrace: [],
  }),
  withProvisionSessionCall: async (_id: string, call: () => Promise<unknown>) => await call(),
}));
vi.mock("../bot/provision-session.js", async (original) => ({
  ...(await original<typeof ProvisionSession>()),
  withProvisionSessionCall: async (_id: string, call: () => Promise<unknown>) => await call(),
  finishProvisionSessionWithPreparation: async (
    sessionId: string,
    prepare: () => Promise<unknown>,
  ) => ({
    finish: {
      session_id: sessionId,
      operation_id: "fixture-finish",
      execution: "completed",
      mutation: "not_dispatched",
      cleanup: "closed",
      closed: true,
      url: "https://app.example.test/",
    },
    prepared: await prepare(),
  }),
}));
const onDemand = vi.hoisted(() => ({
  start: undefined as undefined | ((wire: string) => Promise<void>),
  calls: 0,
}));
vi.mock("../bot/broker/on-demand.js", async (original) => ({
  ...(await original<typeof OnDemand>()),
  // The start contract itself is pinned by on-demand-broker.test.ts.
  ensureOnDemandBroker: async (_profileDir: string, sockets: { wire: string }) => {
    onDemand.calls += 1;
    await onDemand.start?.(sockets.wire);
  },
}));

import { BrowserController } from "../bot/browser.js";
import { OperatorBroker } from "../bot/broker/operator.js";
import { OperatorForwarder } from "../bot/broker/forwarder.js";
import { liveUnixSocket } from "../bot/broker/discovery.js";
import { listenBroker } from "../bot/broker/transport.js";
import { buildToolRegistry, type ToolContext } from "../tools/index.js";
import { callerDelivery } from "../tools/provision-drive.js";
import { createSignupSession, type CapturedCredential, type SignupSession } from "../signup.js";

const SESSION: SignupSession = {
  apiBaseUrl: "https://api.example.test",
  registryBaseUrl: "https://registry.example.test",
  accountId: "acc_01JBROKERKIT",
  agentSessionToken: "agt_broker_kit_token",
  machineToken: "mch_broker_kit_machine",
  savedAt: "2026-11-28T00:00:00.000Z",
};
const KEY = "sk_live_" + "BROKER_DELIVERED_0123456789";

let root: string;
let socket: string;
let closers: Array<() => Promise<void>> = [];
const contexts: Array<ToolContext | undefined> = [];
const drivenSessions: string[] = [];

/** A real broker whose drive captures one key through the same persistence
 * hook a real drive uses, and reports where it went. */
async function startBroker(path: string): Promise<void> {
  const api = { setRequestingAgent: vi.fn(), storeCredential: vi.fn() } as unknown as ApiClient;
  const broker = new OperatorBroker({
    registryBaseUrl: "http://unused.test",
    apiFactory: () => api,
  });
  Object.defineProperty(broker, "tools", {
    value: buildToolRegistry().map((tool) => {
      if (tool.name === "operate_start")
        return {
          ...tool,
          handler: async () => ({ session_id: "internal-1", url: "https://app.example.test/" }),
        };
      if (tool.name === "operate_drive")
        return {
          ...tool,
          handler: async (args: Record<string, unknown>, _api: unknown, context?: ToolContext) => {
            contexts.push(context);
            drivenSessions.push(String(args.session_id));
            const handoff = {
              status: "complete",
              session_id: args.session_id,
              trajectory: [],
              steps: 1,
              seconds: 1,
              jev_calls: 1,
              observation: { url: "https://app.example.test/keys" },
            };
            if (context?.deliverCredentials !== true) return handoff;
            const delivery = callerDelivery();
            await delivery.persistCredentials({
              session_id: String(args.session_id),
              url: "https://app.example.test/keys",
              credentials: { api_key: KEY },
            });
            return { ...handoff, delivered_credentials: delivery.delivered };
          },
        };
      return tool;
    }),
  });
  const listener = await listenBroker(path, {
    call: async (principal, method, params, requestId) =>
      await broker.call(principal, method, params, requestId),
    disconnect: async (principal, explicit) => await broker.disconnect(principal, explicit),
  });
  closers.push(async () => await listener.close());
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ts-signup-broker-"));
  const profile = join(root, "home", ".trusty-squire", "chrome-profile");
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await mkdir(join(root, "sock"), { recursive: true, mode: 0o700 });
  socket = join(root, "sock", "broker.sock");
  vi.stubEnv("TRUSTY_SQUIRE_PROFILE_DIR", profile);
  vi.stubEnv("TRUSTY_SQUIRE_BROKER_SOCKET", socket);
  onDemand.calls = 0;
  onDemand.start = undefined;
  contexts.length = 0;
  drivenSessions.length = 0;
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function driveTwice(captured: CapturedCredential[]) {
  const session = await createSignupSession({
    url: "https://app.example.test/",
    session: SESSION,
    onCredentialCaptured: (credential) => {
      captured.push(credential);
    },
  });
  const first = await session.drive({ goal: "Sign up and create an API key" });
  const second = await session.drive({ goal: "Confirm the key", answer: "k1" });
  await session.close();
  return { first, second };
}

describe("embedded signup kit on the machine's broker", () => {
  it("joins a running broker, never launches Chrome, and receives the captured key on its own connection", async () => {
    await startBroker(socket);
    const launch = vi.spyOn(BrowserController.prototype, "start");
    const captured: CapturedCredential[] = [];
    const { first, second } = await driveTwice(captured);
    expect(first.status).toBe("completed");
    expect(second.status).toBe("completed");
    expect(captured.map((credential) => credential.fields)).toEqual([{ api_key: KEY }]);
    expect(JSON.stringify(first)).not.toContain(KEY);
    // Both drives ran on the one broker session; the kit opened no second tab.
    expect(drivenSessions).toEqual(["internal-1", "internal-1"]);
    expect(contexts.every((context) => context?.deliverCredentials === true)).toBe(true);
    expect(launch).not.toHaveBeenCalled();
  });

  it("starts the broker once when none is running, then drives there", async () => {
    expect(await liveUnixSocket(socket)).toBe(false);
    let started = 0;
    onDemand.start = async (wire) => {
      if (await liveUnixSocket(wire)) return;
      started += 1;
      await startBroker(wire);
    };
    const captured: CapturedCredential[] = [];
    const { first } = await driveTwice(captured);
    expect(first.status).toBe("completed");
    expect(started).toBe(1);
    expect(captured).toHaveLength(1);
  });

  it("hands credentials back only to a client that names delivery; an agent's forwarder gets none", async () => {
    await startBroker(socket);
    const agent = new OperatorForwarder(socket, {
      bind: async () => ({
        account_id: SESSION.accountId,
        agent_session_token: SESSION.agentSessionToken,
        api_base_url: SESSION.apiBaseUrl,
        saved_at: SESSION.savedAt,
      }),
    });
    closers.push(async () => await agent.close());
    const result = (await agent.invoke("operate_drive", {
      url: "https://app.example.test/",
      goal: "Create an API key",
    })) as Record<string, unknown>;
    expect(result.status).toBe("complete");
    expect(result).not.toHaveProperty("delivered_credentials");
    expect(contexts.at(-1)?.deliverCredentials).toBeUndefined();
  });
});

describe("callerDelivery", () => {
  it("collects keys and invented logins for the caller and stores nothing", async () => {
    const delivery = callerDelivery();
    expect(
      await delivery.persistCredentials({
        session_id: "s",
        url: "https://a.test/keys",
        credentials: { api_key: KEY },
      }),
    ).toEqual({ reference: "caller", service: "caller", label: undefined });
    // A web URL is never a key, on this path as on every store path.
    expect(
      await delivery.persistCredentials({
        session_id: "s",
        url: "https://a.test/keys",
        credentials: { api_key: "https://a.test/invite" },
      }),
    ).toBeNull();
    expect(
      await delivery.persistLogin({
        sessionId: "s",
        url: "https://a.test/signup",
        login: "me@a.test",
        password: "pw-1234567890",
      }),
    ).toBe(true);
    expect(delivery.delivered).toEqual([
      { kind: "api_key", url: "https://a.test/keys", fields: { api_key: KEY } },
      {
        kind: "login",
        url: "https://a.test/signup",
        fields: { login: "me@a.test", password: "pw-1234567890" },
      },
    ]);
  });
});
